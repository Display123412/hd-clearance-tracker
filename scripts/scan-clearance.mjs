#!/usr/bin/env node
// STEP 2: clearance scan — searches the clearance category pages across the
// store list and merges results into data/clearance.json, plus a dated
// snapshot in data/history/.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { CLEARANCE_CATEGORIES } from './categories.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');

const TEST_MODE = String(process.env.TEST_MODE || '').toLowerCase() === 'true';
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const RADIUS_MILES = process.env.RADIUS_MILES ? Number(process.env.RADIUS_MILES) : null;
const MAX_PRODUCTS_PER_SEARCH = Math.min(
  Number(process.env.MAX_PRODUCTS_PER_SEARCH || 200),
  744
);

// Markdown-cycle flags Home Depot's clearance pricing follows: a price
// ending in .03 is the last markdown before it drops to a penny, .06 is the
// first markdown, and $0.01 is the penny stage itself.
function markdownFlag(price) {
  if (price == null) return null;
  if (price <= 0.01) return 'PENNY';
  const cents = Math.round(price * 100) % 100;
  if (cents === 3) return 'FINAL MARKDOWN, may go to penny';
  if (cents === 6) return 'first markdown';
  return null;
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function rowKey(row) {
  return `${row.itemId}_${row.storeId}`;
}

async function main() {
  const storesPayload = await loadJson(STORES_FILE, null);
  if (!storesPayload || !storesPayload.stores?.length) {
    throw new Error('data/stores.json is missing or empty — run build-stores.mjs first.');
  }

  const { known: requestedStates } = parseStatesArg(process.env.STATES);
  let stores = storesPayload.stores.filter((s) => requestedStates.includes(s.state));
  if (RADIUS_MILES != null) {
    stores = stores.filter(
      (s) => s.distanceFromGreenfieldMiles != null && s.distanceFromGreenfieldMiles <= RADIUS_MILES
    );
  }
  stores.sort((a, b) => (a.distanceFromGreenfieldMiles ?? Infinity) - (b.distanceFromGreenfieldMiles ?? Infinity));

  if (!stores.length) {
    throw new Error('No stores matched the requested states/radius — nothing to scan.');
  }

  const categories = TEST_MODE ? CLEARANCE_CATEGORIES.slice(0, 1) : CLEARANCE_CATEGORIES;
  const testStores = TEST_MODE ? stores.slice(0, 5) : stores;
  const maxProductsPerSearch = TEST_MODE ? Math.min(MAX_PRODUCTS_PER_SEARCH, 30) : MAX_PRODUCTS_PER_SEARCH;

  console.log(
    `Mode: ${TEST_MODE ? 'TEST (cheap)' : 'FULL'} — ${categories.length} categor${
      categories.length === 1 ? 'y' : 'ies'
    }, ${testStores.length} store(s), maxProductsPerSearch=${maxProductsPerSearch}, minDiscountPercent=${MIN_DISCOUNT_PERCENT}`
  );

  // Group stores by state so each state gets its own monitor (its own
  // onlyChanges memory), as requested.
  const storesByState = new Map();
  for (const s of testStores) {
    if (!storesByState.has(s.state)) storesByState.set(s.state, []);
    storesByState.get(s.state).push(s);
  }

  let runs = 0;
  let productRows = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  const allRows = [];
  const runStarted = Date.now();

  for (const [state, stateStores] of storesByState) {
    // Test mode is for looking at real current data, not week-over-week
    // deltas, so it must not reuse a monitor's onlyChanges memory -- a
    // second test run under the same monitor name would otherwise report
    // "0 changes" even when plenty of clearance items are actually there.
    const monitorName = TEST_MODE ? `hd-clearance-test-${Date.now()}` : `hd-clearance-${state}`;
    console.log(`\n== ${STATE_SEEDS[state]?.label || state}: ${stateStores.length} store(s), monitor "${monitorName}" ==`);
    let result;
    try {
      result = await runActor({
        mode: 'search',
        categoryUrls: categories.map((c) => c.url),
        storeIds: stateStores.map((s) => String(s.storeId)),
        maxProductsPerSearch,
        onlyClearance: true,
        minDiscountPercent: MIN_DISCOUNT_PERCENT,
        onlyChanges: !TEST_MODE,
        monitorName,
        maxConcurrency: 5,
      });
    } catch (err) {
      runs += 1;
      console.error(`  FAILED for ${state}: ${err.message.slice(0, 300)} — skipping this state`);
      continue;
    }
    runs += 1;
    const got = Array.isArray(result.items) ? result.items : [];
    productRows += got.length;
    if (typeof result.usageTotalUsd === 'number') actualCostUsd += result.usageTotalUsd;
    else actualCostKnown = false;
    console.log(`  ${got.length} row(s) returned`);
    allRows.push(...got);
  }
  const runSeconds = Math.round((Date.now() - runStarted) / 1000);

  const storeMeta = new Map(testStores.map((s) => [String(s.storeId), s]));
  const enriched = allRows.map((row) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    return {
      ...row,
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? row.storeDistanceMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      isNewThisWeek: row.change === 'new' || row.change === 'new_item',
    };
  });

  await mkdir(HISTORY_DIR, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const historyFile = path.join(HISTORY_DIR, `${today}${TEST_MODE ? '-test' : ''}.json`);
  await writeFile(historyFile, JSON.stringify(enriched, null, 2));

  // Merge into the persisted clearance list. onlyChanges means most runs
  // only return deltas, so we upsert changed rows and drop ones that ended.
  const existing = await loadJson(CLEARANCE_FILE, { items: [] });
  const byKey = new Map(existing.items.map((row) => [rowKey(row), row]));
  let dropped = 0;
  for (const row of enriched) {
    const key = rowKey(row);
    if (row.change === 'clearance_ended' || row.change === 'out_of_stock') {
      if (byKey.delete(key)) dropped += 1;
      continue;
    }
    byKey.set(key, row);
  }

  const items = [...byKey.values()];
  await writeFile(
    CLEARANCE_FILE,
    JSON.stringify(
      {
        lastUpdated: new Date().toISOString(),
        testMode: TEST_MODE,
        statesScanned: [...storesByState.keys()],
        itemCount: items.length,
        items,
      },
      null,
      2
    )
  );

  // Breakdown of this run's qualifying (post-filter) items by store and by
  // category/department, plus a count of items flagged .03 (final markdown).
  const activeEnriched = enriched.filter(
    (row) => row.change !== 'clearance_ended' && row.change !== 'out_of_stock'
  );
  const byStore = new Map();
  const byCategory = new Map();
  let finalMarkdownCount = 0;
  let pennyCount = 0;
  for (const row of activeEnriched) {
    const storeLabel = `${row.storeName || row.storeId} (${row.storeCity || ''}, ${row.storeState || ''})`;
    byStore.set(storeLabel, (byStore.get(storeLabel) || 0) + 1);
    const catLabel = row.department || 'Unknown department';
    byCategory.set(catLabel, (byCategory.get(catLabel) || 0) + 1);
    if (row.markdownFlag === 'FINAL MARKDOWN, may go to penny') finalMarkdownCount += 1;
    if (row.markdownFlag === 'PENNY') pennyCount += 1;
  }

  console.log(`\nMerged clearance list: ${items.length} active item(s) (${dropped} removed as ended/out of stock).`);
  console.log(`Snapshot saved to data/history/${path.basename(historyFile)}`);
  console.log(`\nSUMMARY: ${activeEnriched.length} item(s) qualified at ${MIN_DISCOUNT_PERCENT}%+ off this run.`);
  console.log(`SUMMARY: ${finalMarkdownCount} item(s) flagged .03 (FINAL MARKDOWN, may go to penny).`);
  console.log(`SUMMARY: ${pennyCount} item(s) flagged PENNY ($0.01).`);
  console.log('SUMMARY: by store:');
  for (const [store, count] of [...byStore.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`SUMMARY:   ${store}: ${count}`);
  }
  console.log('SUMMARY: by category:');
  for (const [cat, count] of [...byCategory.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`SUMMARY:   ${cat}: ${count}`);
  }
  console.log(`SUMMARY: scan wall time (this script only, excludes store rebuild): ${runSeconds}s`);

  if (actualCostKnown) {
    console.log(
      `SUMMARY: Actual Apify cost for this scan: ${formatUsd(actualCostUsd)} ` +
        `(${runs} run(s), ${productRows} product rows scanned — summed from each run's usageTotalUsd)`
    );
  } else {
    const cost = estimateCost({ runs, productRows });
    console.log(
      `SUMMARY: Apify didn't report usageTotalUsd for at least one run; falling back to an estimate: ${formatUsd(cost)} ` +
        `(${runs} run(s), ${productRows} product rows, Free/Starter rates — actual cost depends on your plan)`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
