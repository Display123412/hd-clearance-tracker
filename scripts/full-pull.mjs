#!/usr/bin/env node
// Full In-Store Clearance pull: unlike scan-clearance.mjs (60%+ off
// "worth driving for" deals only), this pulls EVERY item currently on the
// In-Store Clearance facet (N-5yc1vZ7Zbwo6v) at a fixed store set, no
// discount floor -- the whole local clearance catalog, for the
// Penny/Ghost-score catalog browser (catalog.html), not the main deals
// dashboard. Writes data/full-clearance.json (current state) plus a dated
// snapshot in data/full-history/ for price/stock history charts.
//
// Runs twice a week (Mon/Thu), not nightly -- a full, unfiltered per-store
// pull is far more expensive than the deal-filtered scan (every item
// counts, not just 60%+ ones), so it has its own schedule and its own
// cost cap, entirely separate from scan.yml's existing jobs (never
// touches those).
//
// Paginates per store: the actor's own per-call cap is 744 rows. A single
// sitewide call almost always covers a store's whole clearance listing
// (observed listings are far smaller than that), but if a store's sitewide
// call comes back AT the cap, this falls back to per-department category
// URLs for that store only (same escape hatch scan-clearance.mjs already
// uses), so a deep store doesn't silently lose items past 744.
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { SITEWIDE_CLEARANCE_URL, CLEARANCE_CATEGORIES } from './categories.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { mergeFullCatalog } from './full-catalog-store.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const HISTORY_DIR = path.join(DATA_DIR, 'full-history');
const ROLLUP_DIR = path.join(HISTORY_DIR, 'rollup');

// The same 8 "local" stores scan.yml's daily-scan/sunday-big-ticket jobs
// use (see .github/workflows/scan.yml) -- kept as the default so the
// scheduled Mon/Thu run needs no input, but overridable (space or
// comma-separated) for a manual dispatch against a different store set
// (e.g. from the Reports page's "nearest 8 to this zip" picker).
const DEFAULT_STORE_IDS = ['2026', '2011', '2018', '2012', '2037', '2017', '2019', '2014'];
const STORE_IDS = (process.env.STORE_IDS || '')
  .split(/[,\s]+/)
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_PRODUCTS_PER_SEARCH = 744; // actor's own hard cap, see scan-clearance.mjs
const ACTOR_TIMEOUT_SECS = Number(process.env.ACTOR_TIMEOUT_SECS || 900);
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 2.0);
const HISTORY_KEEP_DAYS = 365;

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function runOneCall(url, storeId) {
  const result = await runActor(
    {
      mode: 'search',
      categoryUrls: [url],
      storeIds: [storeId],
      maxProductsPerSearch: MAX_PRODUCTS_PER_SEARCH,
      onlyClearance: false,
      onlyChanges: false,
      maxConcurrency: 1,
      timeoutSecs: ACTOR_TIMEOUT_SECS,
    },
    { retries: 2 }
  );
  const rows = Array.isArray(result.items) ? result.items : [];
  return { rows, usageTotalUsd: result.usageTotalUsd ?? null };
}

async function main() {
  const storesPayload = await loadJson(STORES_FILE, null);
  if (!storesPayload?.stores?.length) {
    throw new Error('data/stores.json is missing or empty -- run build-stores.mjs first.');
  }
  const targetIds = STORE_IDS.length ? STORE_IDS : DEFAULT_STORE_IDS;
  const stores = targetIds
    .map((id) => storesPayload.stores.find((s) => String(s.storeId) === String(id)))
    .filter(Boolean);
  if (!stores.length) {
    throw new Error(`None of the requested store IDs (${targetIds.join(', ')}) were found in data/stores.json.`);
  }

  console.log(`Full catalog pull: ${stores.length} store(s): ${stores.map((s) => `${s.storeName} (${s.storeId})`).join(', ')}`);
  console.log(`Cost cap: ${formatUsd(COST_CAP_USD)}`);

  const isExcludedRow = await loadExcludeMatcher();
  const allRows = [];
  const coveredStoreIds = new Set();
  let runs = 0;
  let productRows = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let homeDepotBlocked = false;
  let homeDepotBlockMessage = null;
  const perStoreCounts = [];

  outer: for (const store of stores) {
    if (actualCostUsd >= COST_CAP_USD) {
      console.warn(`\n** Cost cap ${formatUsd(COST_CAP_USD)} reached -- stopping before ${store.storeName}. **`);
      break;
    }
    console.log(`\n== ${store.storeName} (${store.storeId}) ==`);
    let primary;
    try {
      primary = await runOneCall(SITEWIDE_CLEARANCE_URL, store.storeId);
    } catch (err) {
      if (err.isHomeDepotBlock) {
        homeDepotBlocked = true;
        homeDepotBlockMessage = err.message;
        console.error(`  BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
        break outer;
      }
      console.error(`  FAILED: ${err.message.slice(0, 300)} -- skipping this store`);
      continue;
    }
    runs += 1;
    productRows += primary.rows.length;
    if (primary.usageTotalUsd != null) actualCostUsd += primary.usageTotalUsd;
    else actualCostKnown = false;
    coveredStoreIds.add(String(store.storeId));
    let storeRows = [...primary.rows];
    console.log(`  sitewide: ${primary.rows.length} row(s)${primary.usageTotalUsd != null ? `, ${formatUsd(primary.usageTotalUsd)}` : ''}`);

    if (primary.rows.length >= MAX_PRODUCTS_PER_SEARCH) {
      console.warn(`  ** Hit the ${MAX_PRODUCTS_PER_SEARCH} cap -- falling back to per-department pulls for this store. **`);
      for (const category of CLEARANCE_CATEGORIES) {
        if (actualCostUsd >= COST_CAP_USD) {
          console.warn(`  ** Cost cap reached mid-fallback -- stopping before "${category.department}". **`);
          break;
        }
        let dep;
        try {
          dep = await runOneCall(category.url, store.storeId);
        } catch (err) {
          if (err.isHomeDepotBlock) {
            homeDepotBlocked = true;
            homeDepotBlockMessage = err.message;
            console.error(`    BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
            break outer;
          }
          console.error(`    FAILED (${category.department}): ${err.message.slice(0, 200)} -- skipping`);
          continue;
        }
        runs += 1;
        productRows += dep.rows.length;
        if (dep.usageTotalUsd != null) actualCostUsd += dep.usageTotalUsd;
        else actualCostKnown = false;
        console.log(`    ${category.department}: ${dep.rows.length} row(s)`);
        storeRows.push(...dep.rows.map((r) => ({ ...r, department: r.department || category.department })));
      }
    }

    storeRows = [...new Map(storeRows.map((r) => [`${r.itemId}_${r.storeId}`, r])).values()];
    const beforeExclude = storeRows.length;
    storeRows = storeRows.filter((r) => !isExcludedRow(r));
    const excluded = beforeExclude - storeRows.length;
    perStoreCounts.push({ storeId: store.storeId, storeName: store.storeName, count: storeRows.length, excluded });
    console.log(`  TOTAL for ${store.storeName}: ${storeRows.length} item(s) (${excluded} excluded)`);
    allRows.push(...storeRows);
  }

  const bucketed = backfillDepartments(allRows).map((row) => {
    // type/query/queryType are raw Apify actor passthrough fields -- just
    // scraping artifacts, never meant for a customer-facing data file.
    const { type, query, queryType, ...clean } = row;
    const store = stores.find((s) => String(s.storeId) === String(row.storeId));
    return {
      ...clean,
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? row.storeDistanceMiles ?? null,
      categoryPath: row.category || row.breadcrumb || row.department || null,
      aisle: row.aisle ?? null,
      bay: row.bay ?? null,
    };
  });

  pullLatestData();

  const nowIso = new Date().toISOString();
  const { items, newCount, ghostCount, pennyReadyCount, prunedCount } = await mergeFullCatalog({
    newRows: bucketed,
    coveredStoreIds: homeDepotBlocked ? null : coveredStoreIds, // a blocked run can't tell "gone" from "never checked"
    nowIso,
  });

  await mkdir(HISTORY_DIR, { recursive: true });
  await mkdir(ROLLUP_DIR, { recursive: true });
  const today = nowIso.slice(0, 10);
  await writeFile(path.join(HISTORY_DIR, `${today}.json`), JSON.stringify(items, null, 2));

  const indexFile = path.join(HISTORY_DIR, 'index.json');
  const existingDates = await loadJson(indexFile, []);
  const dates = [...new Set([...(Array.isArray(existingDates) ? existingDates : []), today])].sort();
  await writeFile(indexFile, JSON.stringify(dates, null, 2));

  // Per-store rollup: itemId -> [{date, price, qty}], for fast client-side
  // charting (a 1-year chart would otherwise mean fetching ~104 full
  // snapshot files just to pull out one item's numbers). Bounded to 1 year
  // same as the snapshot files themselves.
  const cutoffMs = Date.now() - HISTORY_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const store of stores) {
    const rollupFile = path.join(ROLLUP_DIR, `${store.storeId}.json`);
    const rollup = await loadJson(rollupFile, {});
    const storeItems = items.filter((r) => String(r.storeId) === String(store.storeId));
    for (const row of storeItems) {
      const series = rollup[row.itemId] || [];
      series.push({ date: today, price: row.clearancePrice ?? row.price ?? null, qty: row.storeQuantity ?? null });
      rollup[row.itemId] = series.filter((pt) => new Date(pt.date).getTime() >= cutoffMs);
    }
    // Drop itemIds this store no longer carries (empty series) so the
    // rollup doesn't grow forever as items rotate off clearance.
    for (const id of Object.keys(rollup)) {
      if (!rollup[id].length) delete rollup[id];
    }
    await writeFile(rollupFile, JSON.stringify(rollup));
  }

  console.log(`\nSUMMARY: ${items.length} total active item(s) across ${stores.length} store(s).`);
  console.log('SUMMARY: by store:');
  for (const c of perStoreCounts) console.log(`SUMMARY:   ${c.storeName}: ${c.count}`);
  console.log(`SUMMARY: ${newCount} new (first seen in the last ${3} days).`);
  console.log(`SUMMARY: ${ghostCount} flagged Ghost (qty unchanged 6+ pulls).`);
  console.log(`SUMMARY: ${pennyReadyCount} with Penny Score >= 70.`);
  if (prunedCount) console.log(`SUMMARY: ${prunedCount} row(s) pruned (no longer on clearance at a covered store).`);
  if (homeDepotBlocked) console.log(`\nSUMMARY: BLOCKED by Home Depot -- ${homeDepotBlockMessage}`);

  if (actualCostKnown) {
    console.log(`\nSUMMARY: Actual Apify cost: ${formatUsd(actualCostUsd)} (${runs} run(s), ${productRows} product rows)`);
  } else {
    console.log(`\nSUMMARY: usageTotalUsd missing for at least one run; estimate: ${formatUsd(estimateCost({ runs, productRows }))}`);
  }

  await appendCost('full-pull', actualCostKnown ? actualCostUsd : null, { storesCovered: coveredStoreIds.size, blocked: homeDepotBlocked });
  await setScanStatus('full-pull', { blocked: homeDepotBlocked, message: homeDepotBlockMessage });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
