#!/usr/bin/env node
// Diagnostic: takes every unique itemId currently tracked (found at ANY of
// the 24 Indiana stores by the all-state scan) and runs stock_check mode
// against the 8 local stores, to find items the local facet search missed
// even though they're genuinely in stock/clearance-priced there. A miss
// here means the In-Store-Clearance facet itself doesn't surface the item
// at that store (facet coverage gap), not a filtering bug -- Part 1's
// isClearance/discount fix is a separate, already-applied change.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const RADIUS_MILES = Number(process.env.RADIUS_MILES || 40);
const ZIP_CODE = process.env.ZIP_CODE || '46140';

function computeDiscountPercent(row) {
  const regular = row.regularPrice;
  const current = row.clearancePrice ?? row.price;
  if (regular == null || current == null || regular <= 0) return null;
  return ((regular - current) / regular) * 100;
}

function rowKey(itemId, storeId) {
  return `${itemId}_${storeId}`;
}

async function loadJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function main() {
  const clearance = await loadJson(CLEARANCE_FILE);
  const storesPayload = await loadJson(STORES_FILE);

  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null && s.distanceFromGreenfieldMiles <= RADIUS_MILES)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles);
  const localStoreIds = new Set(localStores.map((s) => String(s.storeId)));

  const itemIds = [...new Set(clearance.items.map((it) => it.itemId))];
  if (!itemIds.length) {
    throw new Error('data/clearance.json has no items -- run a scan first.');
  }

  const existingKeys = new Set(clearance.items.map((it) => rowKey(it.itemId, it.storeId)));

  console.log(
    `Cross-store check: ${itemIds.length} unique item(s) across all tracked stores, against ` +
      `${localStores.length} local store(s) (${localStores.map((s) => s.storeName).join(', ')})`
  );

  const monitorName = `hd-cross-store-check-${Date.now()}`;
  const result = await runActor({
    mode: 'stock_check',
    productIds: itemIds,
    zipCode: ZIP_CODE,
    maxStores: localStores.length,
    onlyChanges: false,
    maxConcurrency: 1,
    monitorName,
  });

  const rawRows = Array.isArray(result.items) ? result.items : [];
  // Dedupe by itemId+storeId -- the search-mode scan showed the actor can
  // return duplicate rows for the same item/store pair; guard stock_check
  // the same way rather than assume it's unaffected.
  const rows = [...new Map(rawRows.map((r) => [rowKey(r.itemId, r.storeId), r])).values()];
  console.log(`\n${rawRows.length} row(s) returned from stock_check (${rows.length} after dedup)`);

  const localRows = rows.filter((r) => localStoreIds.has(String(r.storeId)));
  console.log(`${localRows.length} row(s) are at one of our local stores`);

  const qualifying = localRows.filter((r) => {
    const discount = computeDiscountPercent(r);
    return discount != null && discount >= MIN_DISCOUNT_PERCENT;
  });
  console.log(`${qualifying.length} row(s) are genuinely ${MIN_DISCOUNT_PERCENT}%+ off at a local store`);

  const missed = qualifying.filter((r) => !existingKeys.has(rowKey(r.itemId, r.storeId)));

  console.log(`\n${missed.length} item(s) the local facet search MISSED but stock_check found:\n`);
  for (const r of missed) {
    const discount = Math.round(computeDiscountPercent(r));
    console.log(
      `- ${r.title} (${r.brand || ''} ${r.model || ''}) @ ${r.storeName}: ` +
        `$${r.clearancePrice ?? r.price} vs $${r.regularPrice} (${discount}% off), ` +
        `isClearance=${r.isClearance}, inStock=${r.inStockAtStore}, qty=${r.storeQuantity}`
    );
  }

  if (typeof result.usageTotalUsd === 'number') {
    console.log(`\nActual Apify cost for this check: ${formatUsd(result.usageTotalUsd)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
