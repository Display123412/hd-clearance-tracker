#!/usr/bin/env node
// STEP 3a: weekly SKU discovery. Runs the sitewide In-Store Clearance
// facet across a set of stores and adds every itemId seen to
// data/watchlist.json (with which stores it was seen at and its best %
// off there). Does NOT write to data/clearance.json or try to price
// anything precisely -- the goal is purely "what SKUs are on clearance
// somewhere right now", since HD clearance SKUs are often available (at
// some price) well beyond the one store/region where they first got
// marked down. The twice-weekly watchlist-check.mjs is what actually
// prices eligible candidates against our 8 local stores.
//
// Two scopes, chosen by SCOPE:
//   midwest  (default) -- every store in the requested STATES (default
//            OH,IL,KY,MI; Indiana is already covered by scan-clearance.mjs),
//            read from data/stores.json. Source tag: 'discovery-midwest',
//            which is an ALWAYS-ELIGIBLE source for the watchlist check
//            (see watchlist.mjs) -- this is exhaustive regional coverage,
//            not a sample, so no corroboration threshold applies.
//   national -- the cached ~150-store nationwide sample (3 stores nearest
//            each state's largest city), read from
//            data/national-sample.json. Source tag: 'discovery-national',
//            which on its OWN only makes a SKU eligible for the local
//            check once seen at 3+ distinct stores AND 60%+ off
//            somewhere -- a single sampled store isn't reliable enough by
//            itself to justify spending stock_check money confirming it
//            against all 8 local stores.
//
// Deliberately skips the per-department fallback scan-clearance.mjs falls
// back to when a batch's sitewide call hits its cap: that fallback costs
// roughly 14x a plain batch call (confirmed in the Dec 2026 8-store full
// scan), and at discovery's scale (dozens to ~15 batches) that cost
// multiplies fast. Discovery doesn't need every single SKU at every
// single store -- a missed item at one store will very likely still
// surface from a different store's batch, from Indiana's own scan, or
// from a Slickdeals add. Completeness here would be expensive for very
// little marginal watchlist coverage.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { SITEWIDE_CLEARANCE_URL } from './categories.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { formatUsd } from './pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');

const SCOPE = (process.env.SCOPE || 'midwest').toLowerCase();
if (!['midwest', 'national'].includes(SCOPE)) {
  throw new Error(`Unknown SCOPE "${SCOPE}" -- must be "midwest" or "national".`);
}
const SOURCE_LABEL = SCOPE === 'national' ? 'discovery-national' : 'discovery-midwest';
const STORES_FILE = path.join(DATA_DIR, SCOPE === 'national' ? 'national-sample.json' : 'stores.json');

const STORE_BATCH_SIZE = Number(process.env.STORE_BATCH_SIZE || 10);
const MAX_PRODUCTS_PER_SEARCH = Math.min(Number(process.env.MAX_PRODUCTS_PER_SEARCH || 500), 744);
const ACTOR_TIMEOUT_SECS = Number(process.env.ACTOR_TIMEOUT_SECS || 900);
// Diagnostic only -- NOT applied to what gets added to the watchlist. The
// watchlist takes every itemId the facet returns, full stop; the discount
// filter only affects what this run's console SUMMARY calls "qualifying",
// for a sense of how rich each batch's results were.
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function computeDiscountPercent(row) {
  const regular = row.regularPrice;
  const current = row.clearancePrice ?? row.price;
  if (regular == null || current == null || regular <= 0) return null;
  return ((regular - current) / regular) * 100;
}

async function main() {
  const storesPayload = await readFile(STORES_FILE, 'utf8').then(JSON.parse).catch(() => null);
  if (!storesPayload || !storesPayload.stores?.length) {
    throw new Error(
      SCOPE === 'national'
        ? 'data/national-sample.json is missing or empty -- run build-national-sample.mjs first.'
        : 'data/stores.json is missing or empty -- run build-stores.mjs first.'
    );
  }

  let stores;
  let scopeLabel;
  if (SCOPE === 'national') {
    // The cached sample IS the scope by default -- but TEST_STATES lets a
    // test run cover just a handful of the sample's states (for a cheap
    // real cost/time sample before committing to the full ~150-store
    // sweep). Raw state-code filter, not parseStatesArg: the national
    // sample isn't limited to the Midwest states states.mjs knows seed
    // ZIPs for.
    stores = storesPayload.stores;
    if (process.env.TEST_STATES) {
      const testStates = process.env.TEST_STATES.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      stores = stores.filter((s) => testStates.includes(s.state));
      scopeLabel = `national sample, TEST_STATES=${testStates.join(',')} (${stores.length} of ${storesPayload.stores.length} stores)`;
    } else {
      scopeLabel = `national sample (${stores.length} stores)`;
    }
  } else {
    const { known: states, unknown } = parseStatesArg(process.env.STATES || 'OH,IL,KY,MI');
    if (unknown.length) {
      console.warn(`Ignoring unknown/unconfigured state(s): ${unknown.join(', ')} (add seed ZIPs in scripts/states.mjs)`);
    }
    if (!states.length) throw new Error('No known states to discover. Check STATES and scripts/states.mjs.');
    // ALL stores in these states -- no radius filter. Discovery is
    // deliberately not limited to "near Greenfield": the whole point is
    // to find SKUs our own local facet never surfaces.
    stores = storesPayload.stores.filter((s) => states.includes(s.state));
    if (!stores.length) {
      throw new Error(
        `No stores cached for ${states.join(', ')} in data/stores.json -- run build-stores.mjs ` +
          `with STATES=${states.join(',')} (or rebuild_stores: true in the workflow) first.`
      );
    }
    scopeLabel = states.map((s) => STATE_SEEDS[s]?.label || s).join(', ');
  }

  console.log(
    `Discovery mode: scope=${SCOPE} (source tag "${SOURCE_LABEL}"), ${stores.length} store(s) — ${scopeLabel}, ` +
      `storeBatchSize=${STORE_BATCH_SIZE}, maxProductsPerSearch=${MAX_PRODUCTS_PER_SEARCH}, ` +
      `actorTimeoutSecs=${ACTOR_TIMEOUT_SECS} (sitewide-only, no per-department fallback)`
  );

  let runs = 0;
  let productRows = 0;
  let pagesScanned = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let capHitBatches = 0;
  const allRows = [];
  const runStarted = Date.now();

  const storesByState = new Map();
  for (const s of stores) {
    const key = s.state || 'unknown';
    if (!storesByState.has(key)) storesByState.set(key, []);
    storesByState.get(key).push(s);
  }

  for (const [state, stateStores] of storesByState) {
    const batches = chunk(stateStores, STORE_BATCH_SIZE);
    for (let b = 0; b < batches.length; b += 1) {
      const batchStores = batches[b];
      console.log(
        `\n== ${STATE_SEEDS[state]?.label || state} / batch ${b + 1}/${batches.length} (${batchStores.length} store(s)) ==`
      );
      let result;
      try {
        result = await runActor(
          {
            mode: 'search',
            categoryUrls: [SITEWIDE_CLEARANCE_URL],
            storeIds: batchStores.map((s) => String(s.storeId)),
            maxProductsPerSearch: MAX_PRODUCTS_PER_SEARCH,
            onlyClearance: false,
            onlyChanges: false,
            maxConcurrency: 5,
            timeoutSecs: ACTOR_TIMEOUT_SECS,
          },
          { retries: 2 }
        );
      } catch (err) {
        console.error(`  FAILED: ${err.message.slice(0, 300)} — skipping this batch`);
        continue;
      }
      runs += 1;
      const rows = Array.isArray(result.items) ? result.items : [];
      productRows += rows.length;
      const pages = result.chargedEventCounts?.['page-scan'] ?? 0;
      pagesScanned += pages;
      if (typeof result.usageTotalUsd === 'number') actualCostUsd += result.usageTotalUsd;
      else actualCostKnown = false;
      if (rows.length >= MAX_PRODUCTS_PER_SEARCH) {
        capHitBatches += 1;
        console.warn(`  ** hit the ${MAX_PRODUCTS_PER_SEARCH} cap -- some SKUs in this batch may be missed (no fallback in discovery mode) **`);
      }
      console.log(
        `  ${rows.length} row(s) returned, ${pages} page(s) scanned` +
          (typeof result.usageTotalUsd === 'number' ? `, ${formatUsd(result.usageTotalUsd)}` : '')
      );
      allRows.push(...rows);
    }
  }
  const runSeconds = Math.round((Date.now() - runStarted) / 1000);

  // Dedupe by itemId+storeId (same duplicate-row risk as the local scan)
  // -- this is also exactly the per-store sighting list the watchlist
  // needs to count distinct stores seen.
  const dedupedRows = [...new Map(allRows.map((row) => [`${row.itemId}_${row.storeId}`, row])).values()];
  const uniqueItemIds = [...new Set(dedupedRows.map((row) => row.itemId))];

  const qualifying = dedupedRows.filter((row) => {
    const d = computeDiscountPercent(row);
    return d != null && d >= MIN_DISCOUNT_PERCENT;
  });

  const watchlist = await loadWatchlist();
  const beforeCount = watchlist.size;
  const nowIso = new Date().toISOString();
  for (const row of dedupedRows) {
    recordSeen(watchlist, row.itemId, SOURCE_LABEL, nowIso, {
      storeId: row.storeId,
      discountPercent: computeDiscountPercent(row),
    });
  }
  const afterAdditions = watchlist.size;
  const staleDropped = pruneStale(watchlist, nowIso);
  const addedThisRun = afterAdditions - beforeCount; // truly-new SKUs, before pruning is applied
  await saveWatchlist(watchlist);

  console.log(`\nSUMMARY: ${stores.length} store(s) scanned (${scopeLabel}) in ${runs} run(s).`);
  console.log(`SUMMARY: ${dedupedRows.length} unique item/store row(s), ${uniqueItemIds.length} unique itemId(s) found.`);
  console.log(`SUMMARY: ${qualifying.length} row(s) were ${MIN_DISCOUNT_PERCENT}%+ off where found (diagnostic only -- not applied to the watchlist).`);
  console.log(`SUMMARY: ${capHitBatches} of ${runs} batch(es) hit the ${MAX_PRODUCTS_PER_SEARCH} cap (no fallback in discovery mode -- some SKUs there may be missed).`);
  console.log(`SUMMARY: watchlist now has ${watchlist.size} SKU(s) (+${addedThisRun} new this run, ${staleDropped} dropped for 30+ days unseen).`);
  console.log(`SUMMARY: ${pagesScanned} page(s) scanned across ${runs} run(s).`);
  console.log(`SUMMARY: wall time: ${runSeconds}s`);

  if (actualCostKnown) {
    console.log(
      `SUMMARY: Actual Apify cost for this discovery run: ${formatUsd(actualCostUsd)} ` +
        `(${runs} run(s), ${productRows} product rows scanned — summed from each run's usageTotalUsd)`
    );
  } else {
    console.log(`SUMMARY: Apify didn't report usageTotalUsd for at least one run -- cost unknown for this run.`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
