#!/usr/bin/env node
// STEP 3b: twice-weekly watchlist sweep (Sun + Wed). Runs stock_check for
// watchlist SKUs against our 8 local stores, keeps genuinely qualifying
// hits (>=60% off), and merges them into data/clearance.json via the
// shared mergeClearance helper -- the same file/shape the local scan
// writes, so the dashboard doesn't need to know which mechanism found an
// item. Never prunes: a partial stock_check sweep of a subset of
// stores/SKUs can't safely judge "missing = gone" the way the exhaustive
// local scan can (see clearance-store.mjs).
//
// Cost cap: every watchlist SKU is a candidate (no eligibility filter --
// national-sample discovery, which used to need a corroboration
// threshold, was dropped for cost reasons), but a hard COST_CAP_USD keeps
// one run's stock_check bill bounded regardless of how big the watchlist
// gets. Lower-priority candidates (see watchlist.mjs's priorityRank) are
// the ones dropped first when the list doesn't fit the budget.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, priorityRank } from './watchlist.mjs';
import { computeDiscountPercent, markdownFlag, mergeClearance, loadJson as loadClearanceJson } from './clearance-store.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { PRICE, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const HISTORY_FILE = path.join(DATA_DIR, 'discovery-history.json');
const HISTORY_KEEP = 104; // ~2 years at twice a week -- plenty to judge a 2-3 week trend, bounded growth

// Discord alert on a price drop or qty-0 transition, added 2026-12-14
// (owner's explicit request, this check moving from weekly to daily).
// Compares each row this run actually checked against clearance.json's
// PREVIOUS value for that itemId+storeId (loaded fresh right after
// pullLatestData() below, before the merge updates it) -- fires on every
// row stock_check returned, not just the ones that clear the discount
// floor, since going out of stock matters regardless of discount.
const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';

async function sendDiscord(title, description, color) {
  if (DRY_RUN || !DISCORD_WEBHOOK_URL) {
    console.log(`  [DRY RUN${DISCORD_WEBHOOK_URL ? '' : ', no DISCORD_WEBHOOK_URL set'}] would post: ${title} -- ${description}`);
    return;
  }
  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [{ title, description, color, timestamp: new Date().toISOString() }] }),
    });
    if (!res.ok) console.error(`  Discord webhook failed: HTTP ${res.status}`);
  } catch (err) {
    console.error(`  Discord webhook error: ${err.message}`);
  }
}

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
// Watchlist entries flagged isBigTicket (seen via the Big Ticket scan --
// see scan-clearance.mjs) use this lower bar instead, so a cross-store
// check catches a Big Ticket SKU at 30%+ off elsewhere, not just 60%+.
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);
const RADIUS_MILES = Number(process.env.RADIUS_MILES || 40); // defines "local" for this check
const ZIP_CODE = process.env.ZIP_CODE || '46140';
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 1.0);

function rowKey(itemId, storeId) {
  return `${itemId}_${storeId}`;
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// A watchlist entry found ONLY via the Ohio/Illinois/Kentucky/Michigan
// discovery scan, never by our own Indiana local scan -- i.e. a genuine
// "Indiana-only scanning would have missed this" find. This is the number
// that answers whether discovery is pulling its weight.
function isDiscoverySourced(entry) {
  return (
    (entry.sources.includes('discovery-midwest') || entry.sources.includes('discovery')) &&
    !entry.sources.includes('local scan') &&
    !entry.sources.includes('big ticket scan')
  );
}

async function main() {
  const storesPayload = JSON.parse(await readFile(STORES_FILE, 'utf8'));
  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null && s.distanceFromGreenfieldMiles <= RADIUS_MILES)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles);
  const storeMeta = new Map(localStores.map((s) => [String(s.storeId), s]));
  if (!localStores.length) throw new Error('No local stores found within RADIUS_MILES -- check data/stores.json.');

  const watchlist = await loadWatchlist();
  if (!watchlist.size) {
    throw new Error('data/watchlist.json is empty -- run scan-clearance.mjs or discover-skus.mjs first.');
  }

  // Exclude list (data/exclude.json) -- fasteners etc. never get a
  // cross-store stock_check call. Watchlist entries carry no title, so
  // this can only key off a candidate's CURRENT clearance.json row; a
  // fastener-tagged itemId that has since dropped off clearance.json
  // isn't caught here (no title left to check against) -- see
  // build-sku-list.mjs's buildHighTier() for the same limitation.
  const isExcludedRow = await loadExcludeMatcher();
  const clearanceForExclude = await loadClearanceJson(CLEARANCE_FILE, { items: [] });
  const excludedIds = new Set(
    (clearanceForExclude.items || []).filter((row) => isExcludedRow(row)).map((row) => String(row.itemId))
  );

  const candidates = [...watchlist.values()].filter((entry) => !excludedIds.has(String(entry.itemId)));
  candidates.sort((a, b) => {
    const pa = priorityRank(a);
    const pb = priorityRank(b);
    if (pa !== pb) return pa - pb;
    return (b.bestDiscountPercent ?? 0) - (a.bestDiscountPercent ?? 0);
  });

  // Rough budget: PRICE.productInStore per item per store, same Free/
  // Starter model used elsewhere for estimates (actual observed rate has
  // run close to this -- see README). Not a hard guarantee against the
  // real Apify bill, just a sizing cap applied before the call is made.
  const estCostPerItem = PRICE.productInStore * localStores.length;
  const maxItems = Math.max(1, Math.floor(COST_CAP_USD / estCostPerItem));
  const toCheck = candidates.slice(0, maxItems);
  const skipped = candidates.slice(maxItems);

  console.log(`Watchlist: ${watchlist.size} SKU(s) total.`);
  console.log(
    `Cost cap $${COST_CAP_USD.toFixed(2)} (~${maxItems} item(s) at ~${formatUsd(estCostPerItem)}/item x ` +
      `${localStores.length} store(s)): checking ${toCheck.length}, skipping ${skipped.length}.`
  );

  if (!toCheck.length) {
    console.log('Nothing to check this run.');
    return;
  }

  console.log(
    `\nChecking ${toCheck.length} SKU(s) against ${localStores.length} local store(s) ` +
      `(${localStores.map((s) => s.storeName).join(', ')})`
  );

  const monitorName = `hd-watchlist-check-${Date.now()}`;
  let result;
  try {
    result = await runActor(
      {
        mode: 'stock_check',
        productIds: toCheck.map((e) => e.itemId),
        zipCode: ZIP_CODE,
        maxStores: localStores.length,
        onlyChanges: false,
        maxConcurrency: 1,
        monitorName,
      },
      { retries: 2 }
    );
  } catch (err) {
    if (err.isHomeDepotBlock) {
      console.error(`BLOCKED: ${err.message} -- stopping this run now, nothing checked.`);
      await setScanStatus('watchlist-check', { blocked: true, message: err.message });
      await appendCost('watchlist-check', null, { blocked: true });
      return;
    }
    throw err;
  }
  await setScanStatus('watchlist-check', { blocked: false });

  const rawRows = Array.isArray(result.items) ? result.items : [];
  // Dedupe by itemId+storeId -- the search-mode scan showed the actor can
  // return duplicate rows for the same item/store pair; guard stock_check
  // the same way rather than assume it's unaffected.
  const rows = [...new Map(rawRows.map((r) => [rowKey(r.itemId, r.storeId), r])).values()];
  console.log(`${rawRows.length} row(s) returned (${rows.length} after dedup)`);

  const localRows = rows.filter((r) => storeMeta.has(String(r.storeId)));
  const qualifying = localRows.filter((r) => {
    const d = computeDiscountPercent(r);
    if (d == null) return false;
    const entry = watchlist.get(String(r.itemId));
    const threshold = entry?.isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
    return d >= threshold;
  });
  const bigTicketQualifying = qualifying.filter((r) => watchlist.get(String(r.itemId))?.isBigTicket).length;
  console.log(
    `${qualifying.length} row(s) are genuinely ${MIN_DISCOUNT_PERCENT}%+ off at a local store ` +
      `(${bigTicketQualifying} of those are Big Ticket SKUs, held to the ${MIN_DISCOUNT_PERCENT_BIG_TICKET}%+ bar instead)`
  );

  const bucketed = backfillDepartments(qualifying);
  const nowIso = new Date().toISOString();
  const newRows = bucketed.map((row) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const entry = watchlist.get(String(row.itemId));
    const foundVia = entry?.sources?.includes('deal post') ? 'deal post' : 'cross-store';
    const dollarSaved =
      row.regularPrice != null && clearancePrice != null
        ? Math.round((row.regularPrice - clearancePrice) * 100) / 100
        : null;
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia,
      isBigTicket: entry?.isBigTicket === true,
      dollarSaved,
      ...(unitPricingFor(row) || {}),
    };
  });

  // Snapshot each checked SKU's watchlist entry BEFORE this run's
  // recordSeen calls mutate it, so "was this discovery-sourced" reflects
  // what it looked like going into this run, not what it looks like after.
  const entrySnapshot = new Map(toCheck.map((e) => [e.itemId, { ...e }]));

  // Refresh data/*.json from origin right before merging -- see
  // git-sync.mjs. No local changes to data/ yet at this point, so this
  // pull is conflict-free. Re-load the watchlist after pulling (rather
  // than reusing the copy loaded at the top of main, which decided what
  // to check) so this run's recordSeen mutations land on top of whatever
  // any other job just committed, not a stale in-memory snapshot.
  pullLatestData();
  const freshWatchlist = await loadWatchlist();

  // Discord alerts: compare every row this run actually checked
  // (localRows -- not just qualifying, since a qty-0 transition matters
  // even for a row that no longer clears the discount floor) against the
  // PREVIOUS clearance.json value for that itemId+storeId, loaded fresh
  // right after the pull above so it reflects the latest committed state,
  // not a stale in-memory copy from before this run's stock_check call.
  const previousClearance = await loadClearanceJson(CLEARANCE_FILE, { items: [] });
  const previousByKey = new Map((previousClearance.items || []).map((r) => [rowKey(r.itemId, r.storeId), r]));
  let alertCount = 0;
  for (const row of localRows) {
    const prev = previousByKey.get(rowKey(row.itemId, row.storeId));
    if (!prev) continue; // nothing to compare against -- not previously tracked at this store
    const store = storeMeta.get(String(row.storeId));
    const storeLabel = store?.storeName || row.storeId;
    const label = row.title || watchlist.get(String(row.itemId))?.label || row.itemId;
    const prevPrice = prev.clearancePrice ?? prev.price ?? null;
    const newPrice = row.clearancePrice ?? row.price ?? null;
    const prevQty = prev.storeQuantity ?? null;
    const newQty = row.storeQuantity ?? null;

    if (prevPrice != null && newPrice != null && newPrice < prevPrice) {
      alertCount += 1;
      await sendDiscord(
        'Price Drop Alert',
        `${label} @ ${storeLabel}: $${prevPrice.toFixed(2)} -> $${newPrice.toFixed(2)}`,
        0x2ecc71
      );
    }
    if (prevQty != null && prevQty > 0 && newQty === 0) {
      alertCount += 1;
      await sendDiscord('Out of Stock Alert', `${label} @ ${storeLabel}: qty ${prevQty} -> 0`, 0xe74c3c);
    }
  }
  if (alertCount) console.log(`\nSent ${alertCount} Discord alert(s) (price drop / out of stock).`);

  // Refresh lastSeen for everything that's still genuinely on clearance
  // somewhere local -- a stock_check reconfirmation is itself a fresh
  // "seen on clearance" signal for the 30-day staleness clock.
  for (const row of qualifying) {
    recordSeen(freshWatchlist, row.itemId, 'cross-store', nowIso, {
      storeId: row.storeId,
      discountPercent: computeDiscountPercent(row),
      isBigTicket: watchlist.get(String(row.itemId))?.isBigTicket === true,
    });
  }
  await saveWatchlist(freshWatchlist);

  // Defense in depth: a stock_check row carries its own real title, so a
  // fastener itemId that slipped past the pre-call filter (no title was
  // available for it at selection time -- see above) still gets caught
  // here, before it ever reaches clearance.json.
  const newRowsFiltered = newRows.filter((row) => !isExcludedRow(row));
  const excludedAfterCheck = newRows.length - newRowsFiltered.length;
  if (excludedAfterCheck > 0) {
    console.log(`Excluded ${excludedAfterCheck} row(s) matching data/exclude.json (fasteners etc.), post-check.`);
  }

  const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows: newRowsFiltered, prune: null });

  console.log(
    `\nMerged ${newRows.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`
  );
  console.log(`  ${newThisWeekCount} new since last seen, ${priceDroppedCount} price drop(s).`);
  const byFoundVia = new Map();
  for (const r of newRows) byFoundVia.set(r.foundVia, (byFoundVia.get(r.foundVia) || 0) + 1);
  for (const [k, v] of byFoundVia) console.log(`  via ${k}: ${v}`);

  // "New local hits" this run, split by whether the underlying SKU was
  // found ONLY via Midwest discovery (i.e. Indiana-only scanning would
  // have missed it) vs. already known from our own local scan -- this is
  // the number that answers whether discovery is worth its cost.
  const newHits = newRows.filter((r) => r.isNewThisWeek);
  const newHitsFromDiscovery = newHits.filter((r) => isDiscoverySourced(entrySnapshot.get(String(r.itemId)) || { sources: [] }));
  const newHitsAlreadyLocal = newHits.length - newHitsFromDiscovery.length;
  console.log(
    `  New local hits this run: ${newHits.length} total (${newHitsFromDiscovery.length} Indiana-only scanning ` +
      `would have missed, ${newHitsAlreadyLocal} already known from local scan).`
  );

  let costUsd = null;
  if (typeof result.usageTotalUsd === 'number') {
    costUsd = result.usageTotalUsd;
    console.log(`\nActual Apify cost for this check: ${formatUsd(costUsd)}`);
  }
  await appendCost('watchlist-check', costUsd);

  const history = await loadJson(HISTORY_FILE, { runs: [] });
  history.runs.push({
    date: nowIso,
    watchlistSize: watchlist.size,
    checkedCount: toCheck.length,
    skippedCount: skipped.length,
    newLocalHitsTotal: newHits.length,
    newLocalHitsFromDiscovery: newHitsFromDiscovery.length,
    newLocalHitsAlreadyLocal: newHitsAlreadyLocal,
    costUsd,
  });
  history.runs = history.runs.slice(-HISTORY_KEEP);
  await writeFile(HISTORY_FILE, JSON.stringify(history, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
