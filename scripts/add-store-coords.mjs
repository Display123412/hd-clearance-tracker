#!/usr/bin/env node
// One-off enrichment: adds { lat, lon } to every store in data/stores.json,
// geocoded from its own zip via the same free api.zippopotam.us lookup
// geo.mjs already uses for distanceFromGreenfieldMiles. No Apify token
// needed -- safe to run locally. Lets the Reports page compute "nearest N
// stores to an arbitrary zip" entirely client-side (Haversine against
// stored lat/lon), without geocoding every store on every page load.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { geocodeZip } from './geo.mjs';

const STORES_FILE = path.join(import.meta.dirname, '..', 'data', 'stores.json');

async function main() {
  const payload = JSON.parse(await readFile(STORES_FILE, 'utf8'));
  let added = 0;
  let failed = 0;
  for (const store of payload.stores) {
    if (store.lat != null && store.lon != null) continue;
    const coords = await geocodeZip(store.zip);
    if (coords) {
      store.lat = coords.lat;
      store.lon = coords.lon;
      added += 1;
    } else {
      failed += 1;
      console.warn(`  Could not geocode store ${store.storeId} (zip ${store.zip})`);
    }
  }
  await writeFile(STORES_FILE, JSON.stringify(payload, null, 2));
  console.log(`Added lat/lon to ${added} store(s), ${failed} failed, out of ${payload.stores.length} total.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
