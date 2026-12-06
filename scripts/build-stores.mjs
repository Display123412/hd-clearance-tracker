#!/usr/bin/env node
// STEP 1: build data/stores.json — every Home Depot in the requested
// state(s), deduped by storeId, each tagged with its distance from
// Greenfield, IN 46140.
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { distanceFromGreenfieldMiles, GREENFIELD_ZIP } from './geo.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const OUT_FILE = path.join(DATA_DIR, 'stores.json');

async function findStoresNear(zipCode) {
  const rows = await runActor({
    mode: 'stores',
    zipCode,
    maxStores: 25,
    radiusMiles: 60,
  });
  return Array.isArray(rows) ? rows : [];
}

async function main() {
  const { known: states, unknown } = parseStatesArg(process.env.STATES);
  if (unknown.length) {
    console.warn(`Ignoring unknown/unconfigured state(s): ${unknown.join(', ')} (add seed ZIPs in scripts/states.mjs)`);
  }
  if (!states.length) {
    throw new Error('No known states to scan. Check the STATES input and scripts/states.mjs.');
  }

  const byStoreId = new Map();
  let runs = 0;
  let storeRowsSeen = 0;

  for (const state of states) {
    const { seedZips, label } = STATE_SEEDS[state];
    console.log(`\n== ${label} (${state}) — searching from ${seedZips.length} seed ZIPs ==`);
    for (const zip of seedZips) {
      process.stdout.write(`  stores near ${zip}... `);
      let rows;
      try {
        rows = await findStoresNear(zip);
      } catch (err) {
        runs += 1;
        console.log(`FAILED (${err.message.slice(0, 150)}) — skipping this seed ZIP`);
        continue;
      }
      runs += 1;
      storeRowsSeen += rows.length;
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
  console.log(`\nDeduped to ${stores.length} unique store(s) across ${states.join(', ')}.`);

  console.log(`Tagging distance from Greenfield, IN ${GREENFIELD_ZIP}...`);
  for (const store of stores) {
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

  await mkdir(DATA_DIR, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    originZip: GREENFIELD_ZIP,
    states,
    storeCount: stores.length,
    stores,
  };
  await writeFile(OUT_FILE, JSON.stringify(payload, null, 2));

  const cost = estimateCost({ runs, storeRows: storeRowsSeen });
  console.log(`\nWrote ${stores.length} stores to data/stores.json`);
  console.log(
    `Estimated Apify cost for this store-list build: ${formatUsd(cost)} ` +
      `(${runs} run(s), ${storeRowsSeen} store rows scanned, Free/Starter rates — actual cost depends on your plan)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
