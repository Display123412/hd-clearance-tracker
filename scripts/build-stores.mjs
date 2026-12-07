#!/usr/bin/env node
// STEP 1: build data/stores.json — every Home Depot in the requested
// state(s), deduped by storeId, each tagged with its distance from
// Greenfield, IN 46140.
//
// Merges into whatever's already cached rather than overwriting the whole
// file: running this for one new state (e.g. STATES=KY to test before
// rolling out the full multi-state discovery) must not wipe out states
// already built in earlier runs (Indiana included). Re-running for a state
// that's already cached replaces just that state's stores (so closures
// get cleaned up), leaving every other cached state untouched.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { distanceFromGreenfieldMiles, GREENFIELD_ZIP } from './geo.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const OUT_FILE = path.join(DATA_DIR, 'stores.json');

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function findStoresNear(zipCode) {
  const result = await runActor({
    mode: 'stores',
    zipCode,
    maxStores: 25,
    radiusMiles: 60,
  });
  return { rows: Array.isArray(result.items) ? result.items : [], usageTotalUsd: result.usageTotalUsd };
}

async function main() {
  const { known: states, unknown } = parseStatesArg(process.env.STATES);
  if (unknown.length) {
    console.warn(`Ignoring unknown/unconfigured state(s): ${unknown.join(', ')} (add seed ZIPs in scripts/states.mjs)`);
  }
  if (!states.length) {
    throw new Error('No known states to scan. Check the STATES input and scripts/states.mjs.');
  }

  const existing = await loadJson(OUT_FILE, { states: [], stores: [] });
  const byStoreId = new Map(existing.stores.map((s) => [s.storeId, s]));
  // Drop any previously-cached stores for the state(s) being rebuilt this
  // run -- they'll be replaced fresh below. Stores for states NOT in this
  // run's STATES input are left untouched.
  for (const [id, s] of byStoreId) {
    if (states.includes(s.state)) byStoreId.delete(id);
  }

  let runs = 0;
  let storeRowsSeen = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;

  for (const state of states) {
    const { seedZips, label } = STATE_SEEDS[state];
    console.log(`\n== ${label} (${state}) — searching from ${seedZips.length} seed ZIPs ==`);
    for (const zip of seedZips) {
      process.stdout.write(`  stores near ${zip}... `);
      let rows, usageTotalUsd;
      try {
        ({ rows, usageTotalUsd } = await findStoresNear(zip));
      } catch (err) {
        runs += 1;
        console.log(`FAILED (${err.message.slice(0, 150)}) — skipping this seed ZIP`);
        continue;
      }
      runs += 1;
      storeRowsSeen += rows.length;
      if (typeof usageTotalUsd === 'number') actualCostUsd += usageTotalUsd;
      else actualCostKnown = false;
      console.log(`${rows.length} found`);
      for (const row of rows) {
        const rowState = String(row.state || '').trim().toUpperCase();
        if (rowState !== state) continue; // keep only stores actually in the target state
        if (!byStoreId.has(row.storeId)) {
          byStoreId.set(row.storeId, { ...row, state: rowState });
        }
      }
    }
  }

  const stores = [...byStoreId.values()];
  if (!stores.length) {
    throw new Error(
      'No stores found across any seed ZIP (every lookup failed or returned nothing) — ' +
      'refusing to overwrite data/stores.json with an empty list. Check APIFY_TOKEN and try again.'
    );
  }
  const newlyFetchedCount = stores.filter((s) => states.includes(s.state)).length;
  console.log(
    `\nRebuilt ${states.join(', ')}: ${newlyFetchedCount} store(s). ` +
      `Merged total across all cached states: ${stores.length}.`
  );

  console.log(`Tagging distance from Greenfield, IN ${GREENFIELD_ZIP}...`);
  for (const store of stores) {
    // Skip stores merged in from an earlier run that already have this --
    // no need to re-hit the free geocoding API for stores we're not
    // touching this run.
    if (store.distanceFromGreenfieldMiles != null) continue;
    store.distanceFromGreenfieldMiles = await distanceFromGreenfieldMiles(store.zip);
  }
  const unresolved = stores.filter((s) => s.distanceFromGreenfieldMiles == null);
  if (unresolved.length) {
    console.warn(
      `  Could not resolve distance for ${unresolved.length} store(s): ${unresolved
        .map((s) => `${s.storeId} (zip ${s.zip})`)
        .join(', ')}`
    );
  }

  stores.sort((a, b) => {
    const da = a.distanceFromGreenfieldMiles ?? Infinity;
    const db = b.distanceFromGreenfieldMiles ?? Infinity;
    return da - db;
  });

  const allStates = [...new Set([...(existing.states || []), ...states])].sort();

  await mkdir(DATA_DIR, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    originZip: GREENFIELD_ZIP,
    states: allStates,
    storeCount: stores.length,
    stores,
  };
  await writeFile(OUT_FILE, JSON.stringify(payload, null, 2));

  console.log(`\nWrote ${stores.length} stores to data/stores.json`);
  if (actualCostKnown) {
    console.log(
      `Actual Apify cost for this store-list build: ${formatUsd(actualCostUsd)} ` +
        `(${runs} run(s), ${storeRowsSeen} store rows scanned — summed from each run's usageTotalUsd)`
    );
  } else {
    const estimate = estimateCost({ runs, storeRows: storeRowsSeen });
    console.log(
      `Apify didn't report usageTotalUsd for at least one run; falling back to an estimate: ${formatUsd(estimate)} ` +
        `(${runs} run(s), ${storeRowsSeen} store rows scanned, Free/Starter rates)`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
