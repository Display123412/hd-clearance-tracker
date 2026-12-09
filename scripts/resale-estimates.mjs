#!/usr/bin/env node
// Populates data/resale-estimates.json: a per-item "what's it worth on
// eBay" cache, read by assets/app.js to show "Est. resale $X / Est. profit
// $Y" on clearance cards. See ebay-client.mjs for the real limitation
// (active-listing median, not true sold comps) and docs/ebay-setup.md for
// how to get EBAY_CLIENT_ID/EBAY_CLIENT_SECRET.
//
// Cached per distinct product (keyed by UPC, falling back to storeSku) for
// RESALE_CACHE_DAYS days (default 7) -- the same SKU at 8 stores needs only
// one lookup, and a weekly cadence keeps this well inside eBay's free-tier
// rate limits instead of re-querying everything on every run.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadJson } from './clearance-store.mjs';
import { searchActiveListingPrices } from './ebay-client.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const ESTIMATES_FILE = path.join(DATA_DIR, 'resale-estimates.json');

const CACHE_DAYS = Number(process.env.RESALE_CACHE_DAYS || 7);
const FEE_RATE = Number(process.env.RESALE_FEE_RATE || 0.13);
// Rough flat shipping estimates -- there's no per-item shipping-cost data
// to draw from, so this is a deliberately simple placeholder the user can
// override by editing data/resale-estimates.json entries directly, or by
// tuning these two env vars.
const SHIPPING_ESTIMATE_DEFAULT = Number(process.env.RESALE_SHIPPING_DEFAULT || 6);
const SHIPPING_ESTIMATE_BIG_TICKET = Number(process.env.RESALE_SHIPPING_BIG_TICKET || 15);
const MAX_LOOKUPS_PER_RUN = Number(process.env.RESALE_MAX_LOOKUPS_PER_RUN || 60);

const CLIENT_ID = process.env.EBAY_CLIENT_ID;
const CLIENT_SECRET = process.env.EBAY_CLIENT_SECRET;

function median(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
}

function cacheKeyFor(item) {
  return item.upc || item.storeSku || null;
}

function isStale(entry) {
  if (!entry || !entry.fetchedAt) return true;
  const ageMs = Date.now() - new Date(entry.fetchedAt).getTime();
  return ageMs >= CACHE_DAYS * 24 * 60 * 60 * 1000;
}

async function main() {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error(
      'Set EBAY_CLIENT_ID and EBAY_CLIENT_SECRET (see docs/ebay-setup.md) -- no lookups can run without them.'
    );
  }

  pullLatestData();
  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const cache = await loadJson(ESTIMATES_FILE, { items: {} });
  if (!cache.items) cache.items = {};

  // One candidate per distinct product (by cache key), not one per store
  // row -- the same SKU carried at several stores needs only one lookup.
  const byKey = new Map();
  for (const it of clearance.items || []) {
    const key = cacheKeyFor(it);
    if (key && !byKey.has(key)) byKey.set(key, it);
  }

  let lookedUp = 0;
  let skippedFresh = 0;
  let failed = 0;

  for (const [key, it] of byKey) {
    if (!isStale(cache.items[key])) {
      skippedFresh += 1;
      continue;
    }
    if (lookedUp >= MAX_LOOKUPS_PER_RUN) {
      console.log(`Reached MAX_LOOKUPS_PER_RUN=${MAX_LOOKUPS_PER_RUN} -- remaining items stay as-is until next run.`);
      break;
    }
    lookedUp += 1;
    try {
      let prices = it.upc
        ? await searchActiveListingPrices({ gtin: it.upc, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
        : [];
      if (!prices.length) {
        const query = [it.brand, it.title].filter(Boolean).join(' ').slice(0, 100);
        if (query) prices = await searchActiveListingPrices({ query, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
      }
      const estResalePrice = median(prices);
      const shippingEstimate = it.isBigTicket ? SHIPPING_ESTIMATE_BIG_TICKET : SHIPPING_ESTIMATE_DEFAULT;
      const cost = it.clearancePrice ?? it.price ?? null;
      const estProfit =
        estResalePrice != null && cost != null
          ? Math.round((estResalePrice * (1 - FEE_RATE) - shippingEstimate - cost) * 100) / 100
          : null;
      cache.items[key] = {
        title: it.title || null,
        upc: it.upc || null,
        storeSku: it.storeSku || null,
        sampleSize: prices.length,
        estResalePrice,
        estProfit,
        shippingEstimate,
        feeRate: FEE_RATE,
        fetchedAt: new Date().toISOString(),
        source: 'ebay-browse-active-listings',
      };
      console.log(`  ${key}: ${prices.length} listing(s) found, median $${estResalePrice ?? '—'}`);
    } catch (err) {
      failed += 1;
      console.error(`  ${key}: FAILED -- ${err.message.slice(0, 200)}`);
    }
  }

  // Drop cache entries for products no longer on clearance.json at all.
  for (const key of Object.keys(cache.items)) {
    if (!byKey.has(key)) delete cache.items[key];
  }

  cache.lastRun = new Date().toISOString();
  await writeFile(ESTIMATES_FILE, JSON.stringify(cache, null, 2) + '\n');

  console.log(
    `\nSUMMARY: ${lookedUp} looked up, ${skippedFresh} already fresh (<${CACHE_DAYS}d), ${failed} failed, ` +
      `${byKey.size} distinct product(s) on clearance, ${Object.keys(cache.items).length} cached.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
