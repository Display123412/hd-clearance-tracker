#!/usr/bin/env node
// STEP 3a: weekly SKU discovery. Runs the sitewide In-Store Clearance
// facet across every store in the requested STATES (default OH,IL,KY,MI;
// Indiana is already covered by scan-clearance.mjs) and adds every itemId
// seen to data/watchlist.json (with which stores it was seen at and its
// best % off there). Does NOT write to data/clearance.json or try to price
// anything precisely -- the goal is purely "what SKUs are on clearance
// somewhere right now", since HD clearance SKUs are often available (at
// some price) well beyond the one store/region where they first got
// marked down. The twice-weekly watchlist-check.mjs is what actually
// prices candidates against our 8 local stores.
//
// Deliberately skips the per-department fallback scan-clearance.mjs falls
// back to when a batch's sitewide call hits its cap: that fallback costs
// roughly 14x a plain batch call (confirmed in the Dec 2026 8-store full
// scan), and at discovery's scale (dozens of batches) that cost multiplies
// fast. Discovery doesn't need every single SKU at every single store -- a
// missed item at one store will very likely still surface from a
// different store's batch, from Indiana's own scan, or from a Slickdeals
// add. Completeness here would be expensive for very little marginal
// watchlist coverage.
//
// DISCOVERY_COST_CAP_USD is a hard per-run ceiling: once this run's
// cumulative cost reaches it, no further batches are started, full stop
// (budget safety takes priority over completeness). This exists because
// real per-store cost varies a lot -- a Kentucky test run that hit its
// per-batch item cap cost ~$0.09/store, vs. a clean Indiana run at
// ~$0.01/store -- and a weekly discovery run needs to hold a hard line
// against a worse-than-expected week blowing the whole month's budget.
//
// Batch rotation: at a tight cap, one run may only afford a handful of
// batches -- without rotation, every run would stall on the same first
// few batches (whichever state/stores sort first) and never reach the
// rest. data/discovery-progress.json remembers where the last run left
// off and starts there, so a capped run still works its way around every
// state's stores over successive weeks instead of getting stuck on one.
import { readFile, writeFile } from 'node:fs/promises';
import { runActor } from './apify-client.mjs';
import { SITEWIDE_CLEARANCE_URL } from './categories.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { formatUsd } from './pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { appendCost } from './cost-log.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const STORES_FILE = new URL('../data/stores.json', import.meta.url);
const PROGRESS_FILE = new URL('../data/discovery-progress.json', import.meta.url);
const SOURCE_LABEL = 'discovery-midwest';

const STORE_BATCH_SIZE = Number(process.env.STORE_BATCH_SIZE || 10);
const MAX_PRODUCTS_PER_SEARCH = Math.min(Number(process.env.MAX_PRODUCTS_PER_SEARCH || 500), 744);
const ACTOR_TIMEOUT_SECS = Number(process.env.ACTOR_TIMEOUT_SECS || 900);
// Diagnostic only -- NOT applied to what gets added to the watchlist. The
// watchlist takes every itemId the facet returns, full stop; the discount
// filter only affects what this run's console SUMMARY calls "qualifying",
// for a sense of how rich each batch's results were.
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const DISCOVERY_COST_CAP_USD = Number(process.env.DISCOVERY_COST_CAP_USD || 2.5);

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

async function loadProgress() {
  try {
    return JSON.parse(await readFile(PROGRESS_FILE, 'utf8'));
  } catch {
    return { nextBatchIndex: 0 };
  }
}

async function main() {
  const storesPayload = await readFile(STORES_FILE, 'utf8').then(JSON.parse).catch(() => null);
  if (!storesPayload || !storesPayload.stores?.length) {
    throw new Error('data/stores.json is missing or empty -- run build-stores.mjs first.');
  }

  const { known: states, unknown } = parseStatesArg(process.env.STATES || 'OH,IL,KY,MI');
  if (unknown.length) {
    console.warn(`Ignoring unknown/unconfigured state(s): ${unknown.join(', ')} (add seed ZIPs in scripts/states.mjs)`);
  }
  if (!states.length) throw new Error('No known states to discover. Check STATES and scripts/states.mjs.');
  // ALL stores in these states -- no radius filter. Discovery is
  // deliberately not limited to "near Greenfield": the whole point is to
  // find SKUs our own local facet never surfaces.
  const stores = storesPayload.stores.filter((s) => states.includes(s.state));
  if (!stores.length) {
    throw new Error(
      `No stores cached for ${states.join(', ')} in data/stores.json -- run build-stores.mjs ` +
        `with STATES=${states.join(',')} (or rebuild_stores: true in the workflow) first.`
    );
  }
  const scopeLabel = states.map((s) => STATE_SEEDS[s]?.label || s).join(', ');

  const storesByState = new Map();
  for (const s of stores) {
    const key = s.state || 'unknown';
    if (!storesByState.has(key)) storesByState.set(key, []);
    storesByState.get(key).push(s);
  }

  const allBatches = [];
  for (const [state, stateStores] of storesByState) {
    for (const batchStores of chunk(stateStores, STORE_BATCH_SIZE)) {
      allBatches.push({ state, stores: batchStores });
    }
  }

  const progress = await loadProgress();
  const startIdx = allBatches.length ? ((progress.nextBatchIndex % allBatches.length) + allBatches.length) % allBatches.length : 0;
  const rotatedBatches = [...allBatches.slice(startIdx), ...allBatches.slice(0, startIdx)];

  console.log(
    `Discovery mode: ${stores.length} store(s) in ${allBatches.length} batch(es) — ${scopeLabel}, ` +
      `storeBatchSize=${STORE_BATCH_SIZE}, maxProductsPerSearch=${MAX_PRODUCTS_PER_SEARCH}, ` +
      `actorTimeoutSecs=${ACTOR_TIMEOUT_SECS} (sitewide-only, no per-department fallback), ` +
      `cost cap $${DISCOVERY_COST_CAP_USD.toFixed(2)}, starting at batch index ${startIdx} (rotation)`
  );

  let runs = 0;
  let productRows = 0;
  let pagesScanned = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let capHitBatches = 0;
  let stoppedOnCostCap = false;
  let storesProcessed = 0;
  let batchesProcessed = 0;
  let homeDepotBlocked = false;
  let homeDepotBlockMessage = null;
  const allRows = [];
  const runStarted = Date.now();

  for (const { state, stores: batchStores } of rotatedBatches) {
    if (actualCostUsd >= DISCOVERY_COST_CAP_USD) {
      stoppedOnCostCap = true;
      console.warn(
        `\n** Cost cap $${DISCOVERY_COST_CAP_USD.toFixed(2)} reached (spent ${formatUsd(actualCostUsd)}) -- ` +
          `stopping with ${allBatches.length - batchesProcessed} batch(es) left this run. **`
      );
      break;
    }
    console.log(
      `\n== ${STATE_SEEDS[state]?.label || state} / batch ${batchesProcessed + 1}/${allBatches.length} ` +
        `(${batchStores.length} store(s)) ==`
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
          maxConcurrency: 1,
          timeoutSecs: ACTOR_TIMEOUT_SECS,
        },
        { retries: 2 }
      );
    } catch (err) {
      if (err.isHomeDepotBlock) {
        homeDepotBlocked = true;
        homeDepotBlockMessage = err.message;
        console.error(`  BLOCKED: ${err.message.slice(0, 300)} — stopping this run now, not retrying further batches.`);
        batchesProcessed += 1;
        break;
      }
      console.error(`  FAILED: ${err.message.slice(0, 300)} — skipping this batch`);
      batchesProcessed += 1;
      continue;
    }
    runs += 1;
    batchesProcessed += 1;
    storesProcessed += batchStores.length;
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
  const runSeconds = Math.round((Date.now() - runStarted) / 1000);

  if (allBatches.length) {
    const nextBatchIndex = (startIdx + batchesProcessed) % allBatches.length;
    await writeFile(PROGRESS_FILE, JSON.stringify({ nextBatchIndex, updatedAt: new Date().toISOString() }, null, 2));
  }

  // Dedupe by itemId+storeId (same duplicate-row risk as the local scan)
  // -- this is also exactly the per-store sighting list the watchlist
  // needs to count distinct stores seen.
  const dedupedRows = [...new Map(allRows.map((row) => [`${row.itemId}_${row.storeId}`, row])).values()];
  const uniqueItemIds = [...new Set(dedupedRows.map((row) => row.itemId))];

  const qualifying = dedupedRows.filter((row) => {
    const d = computeDiscountPercent(row);
    return d != null && d >= MIN_DISCOUNT_PERCENT;
  });

  // Refresh data/*.json from origin right before merging -- see
  // git-sync.mjs. No local changes to data/ yet at this point, so this
  // pull is conflict-free.
  pullLatestData();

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

  console.log(`\nSUMMARY: ${storesProcessed} of ${stores.length} store(s) scanned (${batchesProcessed}/${allBatches.length} batch(es), ${scopeLabel}) in ${runs} run(s).`);
  if (homeDepotBlocked) {
    console.log(`SUMMARY: BLOCKED by Home Depot -- ${homeDepotBlockMessage}`);
  }
  if (stoppedOnCostCap) {
    console.log(
      `SUMMARY: stopped early on the $${DISCOVERY_COST_CAP_USD.toFixed(2)} cost cap -- next run picks up at batch ` +
        `index ${(startIdx + batchesProcessed) % allBatches.length} (rotation).`
    );
  }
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

  await appendCost('discovery', actualCostKnown ? actualCostUsd : null, { blocked: homeDepotBlocked });
  await setScanStatus('discovery', { blocked: homeDepotBlocked, message: homeDepotBlockMessage });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
