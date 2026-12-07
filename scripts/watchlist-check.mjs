#!/usr/bin/env node
// STEP 3b: twice-weekly watchlist sweep (Sun + Wed). Runs stock_check for
// the FULL watchlist against our 8 local stores, keeps genuinely
// qualifying hits (>=60% off), and merges them into data/clearance.json
// via the shared mergeClearance helper -- the same file/shape the local
// scan writes, so the dashboard doesn't need to know which mechanism
// found an item. Never prunes: a partial stock_check sweep of a subset of
// stores/SKUs can't safely judge "missing = gone" the way the exhaustive
// local scan can (see clearance-store.mjs).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { loadWatchlist, saveWatchlist, recordSeen } from './watchlist.mjs';
import { computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';
import { formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const RADIUS_MILES = Number(process.env.RADIUS_MILES || 40); // defines "local" for this check
const ZIP_CODE = process.env.ZIP_CODE || '46140';

function rowKey(itemId, storeId) {
  return `${itemId}_${storeId}`;
}

async function main() {
  const storesPayload = JSON.parse(await readFile(STORES_FILE, 'utf8'));
  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null && s.distanceFromGreenfieldMiles <= RADIUS_MILES)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles);
  const storeMeta = new Map(localStores.map((s) => [String(s.storeId), s]));
  if (!localStores.length) throw new Error('No local stores found within RADIUS_MILES -- check data/stores.json.');

  const watchlist = await loadWatchlist();
  const itemIds = [...watchlist.keys()];
  if (!itemIds.length) {
    throw new Error('data/watchlist.json is empty -- run scan-clearance.mjs or discover-skus.mjs first.');
  }

  console.log(
    `Watchlist check: ${itemIds.length} SKU(s) on the watchlist, against ${localStores.length} local store(s) ` +
      `(${localStores.map((s) => s.storeName).join(', ')})`
  );

  const monitorName = `hd-watchlist-check-${Date.now()}`;
  const result = await runActor(
    {
      mode: 'stock_check',
      productIds: itemIds,
      zipCode: ZIP_CODE,
      maxStores: localStores.length,
      onlyChanges: false,
      monitorName,
    },
    { retries: 2 }
  );

  const rawRows = Array.isArray(result.items) ? result.items : [];
  // Dedupe by itemId+storeId -- the search-mode scan showed the actor can
  // return duplicate rows for the same item/store pair; guard stock_check
  // the same way rather than assume it's unaffected.
  const rows = [...new Map(rawRows.map((r) => [rowKey(r.itemId, r.storeId), r])).values()];
  console.log(`${rawRows.length} row(s) returned (${rows.length} after dedup)`);

  const localRows = rows.filter((r) => storeMeta.has(String(r.storeId)));
  const qualifying = localRows.filter((r) => {
    const d = computeDiscountPercent(r);
    return d != null && d >= MIN_DISCOUNT_PERCENT;
  });
  console.log(`${qualifying.length} row(s) are genuinely ${MIN_DISCOUNT_PERCENT}%+ off at a local store`);

  const bucketed = backfillDepartments(qualifying);
  const nowIso = new Date().toISOString();
  const newRows = bucketed.map((row) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const entry = watchlist.get(String(row.itemId));
    const foundVia = entry?.sources?.includes('deal post') ? 'deal post' : 'cross-store';
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia,
    };
  });

  // Refresh lastSeen for everything that's still genuinely on clearance
  // somewhere local -- a stock_check reconfirmation is itself a fresh
  // "seen on clearance" signal for the 30-day staleness clock.
  for (const row of qualifying) recordSeen(watchlist, row.itemId, 'cross-store', nowIso);
  await saveWatchlist(watchlist);

  const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows, prune: null });

  console.log(
    `\nMerged ${newRows.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`
  );
  console.log(`  ${newThisWeekCount} new since last seen, ${priceDroppedCount} price drop(s).`);
  const byFoundVia = new Map();
  for (const r of newRows) byFoundVia.set(r.foundVia, (byFoundVia.get(r.foundVia) || 0) + 1);
  for (const [k, v] of byFoundVia) console.log(`  via ${k}: ${v}`);

  if (typeof result.usageTotalUsd === 'number') {
    console.log(`\nActual Apify cost for this check: ${formatUsd(result.usageTotalUsd)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
