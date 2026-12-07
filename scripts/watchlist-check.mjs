#!/usr/bin/env node
// STEP 3b: twice-weekly watchlist sweep (Sun + Wed). Runs stock_check for
// eligible watchlist SKUs against our 8 local stores, keeps genuinely
// qualifying hits (>=60% off), and merges them into data/clearance.json
// via the shared mergeClearance helper -- the same file/shape the local
// scan writes, so the dashboard doesn't need to know which mechanism
// found an item. Never prunes: a partial stock_check sweep of a subset of
// stores/SKUs can't safely judge "missing = gone" the way the exhaustive
// local scan can (see clearance-store.mjs).
//
// Eligibility + cost cap: not every watchlist SKU gets checked every run.
// A SKU found only in the national sample (one of ~150 stores
// nationwide) is unreliable on its own -- it has to clear
// isEligibleForLocalCheck's bar (seen at 3+ distinct stores AND 60%+ off
// somewhere) before it's worth spending a stock_check call on. Every SKU
// from a source that already covers our region (Indiana's own scan, the
// Ohio/Illinois/Kentucky/Michigan exhaustive discovery, or one already
// confirmed locally / tipped via Slickdeals) is always eligible. Even
// among eligible SKUs, a hard COST_CAP_USD keeps one run's stock_check
// bill bounded -- lower-priority (national-sample-only) candidates are
// the ones dropped first when the list doesn't fit the budget.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import {
  loadWatchlist,
  saveWatchlist,
  recordSeen,
  isEligibleForLocalCheck,
  priorityRank,
  isNationalOnly,
} from './watchlist.mjs';
import { computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';
import { PRICE, formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const HISTORY_FILE = path.join(DATA_DIR, 'discovery-history.json');
const HISTORY_KEEP = 104; // ~2 years at twice a week -- plenty to judge a 2-3 week trend, bounded growth

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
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

  const eligible = [...watchlist.values()].filter(isEligibleForLocalCheck);
  eligible.sort((a, b) => {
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
  const toCheck = eligible.slice(0, maxItems);
  const skipped = eligible.slice(maxItems);

  console.log(
    `Watchlist: ${watchlist.size} SKU(s) total, ${eligible.length} eligible for a local check ` +
      `(always-eligible sources, or national-sample seen at 3+ stores and 60%+ off somewhere).`
  );
  console.log(
    `Cost cap $${COST_CAP_USD.toFixed(2)} (~${maxItems} item(s) at ~${formatUsd(estCostPerItem)}/item x ` +
      `${localStores.length} store(s)): checking ${toCheck.length}, skipping ${skipped.length}.`
  );
  if (skipped.length) {
    const skippedNational = skipped.filter(isNationalOnly).length;
    console.log(
      `  Skipped breakdown: ${skippedNational} national-sample-only, ${skipped.length - skippedNational} other ` +
        `(shouldn't normally happen -- always-eligible SKUs are checked first).`
    );
  }

  if (!toCheck.length) {
    console.log('Nothing to check this run.');
    return;
  }

  console.log(
    `\nChecking ${toCheck.length} SKU(s) against ${localStores.length} local store(s) ` +
      `(${localStores.map((s) => s.storeName).join(', ')})`
  );

  const monitorName = `hd-watchlist-check-${Date.now()}`;
  const result = await runActor(
    {
      mode: 'stock_check',
      productIds: toCheck.map((e) => e.itemId),
      zipCode: ZIP_CODE,
      maxStores: localStores.length,
      onlyChanges: false,
      monitorName,
    },
    { retries: 2 }
  );

  const rawRows = Array.isArray(result.items) ? result.items : [];
  // Dedupe by itemId+storeId -- the search-mode scan showed the actor can
  // return duplicate rows for the same item/store pair; guard stock_check
  // the same way rather than assume it's unaffected.
  const rows = [...new Map(rawRows.map((r) => [rowKey(r.itemId, r.storeId), r])).values()];
  console.log(`${rawRows.length} row(s) returned (${rows.length} after dedup)`);

  const localRows = rows.filter((r) => storeMeta.has(String(r.storeId)));
  const qualifying = localRows.filter((r) => {
    const d = computeDiscountPercent(r);
    return d != null && d >= MIN_DISCOUNT_PERCENT;
  });
  console.log(`${qualifying.length} row(s) are genuinely ${MIN_DISCOUNT_PERCENT}%+ off at a local store`);

  const bucketed = backfillDepartments(qualifying);
  const nowIso = new Date().toISOString();
  const newRows = bucketed.map((row) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const entry = watchlist.get(String(row.itemId));
    const foundVia = entry?.sources?.includes('deal post') ? 'deal post' : 'cross-store';
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia,
    };
  });

  // Snapshot each checked SKU's watchlist entry BEFORE this run's
  // recordSeen calls mutate it, so "was this national-only" reflects
  // what justified checking it, not what it looks like after.
  const entrySnapshot = new Map(toCheck.map((e) => [e.itemId, { ...e }]));

  // Refresh lastSeen for everything that's still genuinely on clearance
  // somewhere local -- a stock_check reconfirmation is itself a fresh
  // "seen on clearance" signal for the 30-day staleness clock.
  for (const row of qualifying) {
    recordSeen(watchlist, row.itemId, 'cross-store', nowIso, {
      storeId: row.storeId,
      discountPercent: computeDiscountPercent(row),
    });
  }
  await saveWatchlist(watchlist);

  const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows, prune: null });

  console.log(
    `\nMerged ${newRows.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`
  );
  console.log(`  ${newThisWeekCount} new since last seen, ${priceDroppedCount} price drop(s).`);
  const byFoundVia = new Map();
  for (const r of newRows) byFoundVia.set(r.foundVia, (byFoundVia.get(r.foundVia) || 0) + 1);
  for (const [k, v] of byFoundVia) console.log(`  via ${k}: ${v}`);

  // "New local hits" this run, split by whether the underlying SKU was
  // ONLY known from the national sample (vs. Midwest/local/already-known)
  // -- this is the number to watch over the next few weeks to judge
  // whether national discovery is pulling its weight.
  const newHits = newRows.filter((r) => r.isNewThisWeek);
  const newHitsNational = newHits.filter((r) => isNationalOnly(entrySnapshot.get(String(r.itemId)) || { sources: [] }));
  const newHitsOther = newHits.length - newHitsNational.length;
  console.log(
    `  New local hits this run: ${newHits.length} total (${newHitsNational.length} national-sample-only, ` +
      `${newHitsOther} Midwest/local/already-known).`
  );

  let costUsd = null;
  if (typeof result.usageTotalUsd === 'number') {
    costUsd = result.usageTotalUsd;
    console.log(`\nActual Apify cost for this check: ${formatUsd(costUsd)}`);
  }

  const history = await loadJson(HISTORY_FILE, { runs: [] });
  history.runs.push({
    date: nowIso,
    watchlistSize: watchlist.size,
    eligibleCount: eligible.length,
    checkedCount: toCheck.length,
    skippedCount: skipped.length,
    newLocalHitsTotal: newHits.length,
    newLocalHitsNational: newHitsNational.length,
    newLocalHitsOther: newHitsOther,
    costUsd,
  });
  history.runs = history.runs.slice(-HISTORY_KEEP);
  await writeFile(HISTORY_FILE, JSON.stringify(history, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
