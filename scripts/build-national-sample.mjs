#!/usr/bin/env node
// Builds data/national-sample.json: the 3 Home Depot stores nearest each
// state's largest city (see scripts/national-cities.mjs), ~150 stores
// total. This is a SAMPLE for discover-skus.mjs's national scope, not an
// exhaustive per-state list like data/stores.json -- a store can end up in
// the sample from a neighboring state's seed city (e.g. a store just over
// the NJ/NY line showing up for Newark), which is fine: the sample's job is
// "stores spread around the country", not "one store list per state".
//
// The actor's own 'stores' mode already returns each row's distance from
// the search zip (distanceMiles) -- no separate geocoding step needed here
// (unlike build-stores.mjs's distanceFromGreenfieldMiles, which the
// national sample doesn't need at all: watchlist-check.mjs only prices
// SKUs at the LOCAL stores from data/stores.json, never at sample stores).
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { NATIONAL_CITY_SEEDS } from './national-cities.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const OUT_FILE = path.join(DATA_DIR, 'national-sample.json');
const STORES_PER_CITY = 3;
// Wider than build-stores.mjs's 60: a handful of these seed cities (e.g.
// Anchorage, Billings, Cheyenne, Fargo) are in genuinely low-density
// states where the 3 nearest Home Depots can be well past 60 miles out.
// 100 is the actor's own hard cap (confirmed: a radiusMiles above 100 is
// rejected with a 400 "Field input.radiusMiles must be <= 100" for every
// single seed city) -- can't go wider than that regardless.
const RADIUS_MILES = Math.min(Number(process.env.RADIUS_MILES || 100), 100);

async function findStoresNear(zipCode) {
  const result = await runActor({
    mode: 'stores',
    zipCode,
    maxStores: 25,
    radiusMiles: RADIUS_MILES,
  });
  return { rows: Array.isArray(result.items) ? result.items : [], usageTotalUsd: result.usageTotalUsd };
}

async function main() {
  const byStoreId = new Map();
  let runs = 0;
  let storeRowsSeen = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let emptySeeds = [];

  for (const seed of NATIONAL_CITY_SEEDS) {
    process.stdout.write(`${seed.state} (${seed.city}, ${seed.zip})... `);
    let rows, usageTotalUsd;
    try {
      ({ rows, usageTotalUsd } = await findStoresNear(seed.zip));
    } catch (err) {
      runs += 1;
      console.log(`FAILED (${err.message.slice(0, 150)}) — skipping this seed`);
      continue;
    }
    runs += 1;
    storeRowsSeen += rows.length;
    if (typeof usageTotalUsd === 'number') actualCostUsd += usageTotalUsd;
    else actualCostKnown = false;

    const nearest = [...rows].sort((a, b) => (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity)).slice(0, STORES_PER_CITY);
    if (!nearest.length) emptySeeds.push(seed);
    console.log(`${nearest.length} store(s) kept (of ${rows.length} found)`);

    for (const row of nearest) {
      if (!byStoreId.has(row.storeId)) {
        byStoreId.set(row.storeId, { ...row, sampledFor: `${seed.city}, ${seed.state}` });
      }
    }
  }

  const stores = [...byStoreId.values()].sort((a, b) => a.storeId.localeCompare(b.storeId));
  if (!stores.length) {
    throw new Error('No stores found across any seed city — refusing to write an empty national-sample.json.');
  }
  if (emptySeeds.length) {
    console.warn(
      `\nNo stores found within ${RADIUS_MILES} miles for: ${emptySeeds.map((s) => `${s.city}, ${s.state}`).join('; ')} ` +
        `— consider raising RADIUS_MILES for these.`
    );
  }

  await mkdir(DATA_DIR, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    seedCities: NATIONAL_CITY_SEEDS.length,
    storesPerCity: STORES_PER_CITY,
    radiusMiles: RADIUS_MILES,
    storeCount: stores.length,
    stores,
  };
  await writeFile(OUT_FILE, JSON.stringify(payload, null, 2));

  console.log(`\nWrote ${stores.length} store(s) to data/national-sample.json (from ${NATIONAL_CITY_SEEDS.length} seed cities, ${emptySeeds.length} empty).`);
  if (actualCostKnown) {
    console.log(
      `Actual Apify cost for this sample build: ${formatUsd(actualCostUsd)} ` +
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
