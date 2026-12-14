// One-off: re-check specific itemIds (ITEM_IDS env var, comma-separated)
// against s_actors' own stock_check, one call per store that currently
// has a row for any of those itemIds. Same merge logic as
// verify-stock-sweep.mjs, scoped down to a handful of items instead of
// the whole dataset -- for a user-flagged item (e.g. one that errors on
// the live product page) or a quick "does s_actors still agree" check.
//
// Also logs each raw actor row IN FULL (not just the fields we persist),
// so an ad-hoc run can inspect what stock_check actually returns -- e.g.
// whether it carries an aisle/bay location field at all (see
// docs/scale-plan.md -- this was a hypothesis, never actually confirmed
// against a live response).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { pullLatestData } from './git-sync.mjs';
import { rowKey, computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const COST_CAP_USD = Number(process.env.COST_CAP_USD || '0.05');
const MAX_STORES_PER_CALL = 1;
// Discovery mode: an itemId with ZERO existing row (e.g. a hidden-price
// in-store-only item that never surfaces via the facet-browse scan --
// confirmed 2026-12-14 for the Vigoro Weed & Feed line at Crawfordsville,
// whose own product page shows real stock but which never appears
// anywhere in Home Depot's own 105-result sitewide clearance facet
// listing, checked page by page) can still be added for specific named
// stores, bypassing the facet blind spot entirely via a direct
// stock_check. Opt-in only (DISCOVER_STORE_IDS), so this never changes
// behavior for the plain "refresh what we already have" use this script
// was built for.
const DISCOVER_STORE_IDS = String(process.env.DISCOVER_STORE_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ITEM_IDS = String(process.env.ITEM_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function groupByStore(rows) {
  const byStore = new Map();
  for (const row of rows) {
    const storeId = String(row.storeId);
    if (!byStore.has(storeId)) {
      byStore.set(storeId, { storeId, storeName: row.storeName, zip: row.storeZip, itemIds: new Set() });
    }
    byStore.get(storeId).itemIds.add(String(row.itemId));
  }
  return [...byStore.values()].map((s) => ({ ...s, itemIds: [...s.itemIds] }));
}

async function discoverNewItems(itemIds) {
  const stores = (await loadJson(STORES_FILE, { stores: [] })).stores || [];
  const targetStores = DISCOVER_STORE_IDS.map((id) => stores.find((s) => String(s.storeId) === id)).filter(Boolean);
  const missing = DISCOVER_STORE_IDS.filter((id) => !stores.some((s) => String(s.storeId) === id));
  if (missing.length) console.log(`DISCOVER_STORE_IDS not found in data/stores.json, skipped: ${missing.join(', ')}`);
  if (!targetStores.length) return;

  console.log(`\nDiscovery mode: checking ${itemIds.join(', ')} at ${targetStores.length} named store(s) directly (no existing row to refresh).`);
  const discovered = [];
  let spentUsd = 0;
  for (const store of targetStores) {
    const estimate = estimateCost({ runs: 1, storeRows: MAX_STORES_PER_CALL, productRows: itemIds.length * MAX_STORES_PER_CALL });
    if (spentUsd + estimate > COST_CAP_USD) {
      console.log(`Stopping discovery: cost cap reached before store ${store.storeId} (${store.storeName}).`);
      break;
    }
    console.log(`\n[${store.storeId}] ${store.storeName} (zip ${store.zip}): checking ${itemIds.join(', ')}...`);
    let result;
    try {
      result = await runActor(
        {
          mode: 'stock_check',
          productIds: itemIds,
          zipCode: store.zip,
          maxStores: MAX_STORES_PER_CALL,
          onlyChanges: false,
          maxConcurrency: 1,
          monitorName: `hd-recheck-discover-${store.storeId}-${Date.now()}`,
        },
        { retries: 2 }
      );
    } catch (err) {
      if (err.isHomeDepotBlock) {
        console.error(`BLOCKED at store ${store.storeId} (${store.storeName}): ${err.message}`);
        break;
      }
      throw err;
    }
    const actualCost = result.usageTotalUsd ?? estimate;
    spentUsd += actualCost;
    const rawRows = Array.isArray(result.items) ? result.items : [];
    console.log(`  ${rawRows.length} row(s) returned, cost ${formatUsd(actualCost)} (running total ${formatUsd(spentUsd)}).`);
    for (const raw of rawRows) {
      console.log(`  --- raw row: itemId ${raw.itemId} at store ${raw.storeId} ---`);
      console.log(JSON.stringify(raw, null, 2));
      if (String(raw.storeId) !== store.storeId || raw.isClearance !== true) continue;
      const hiddenPrice = raw.clearancePrice == null && raw.price == null;
      discovered.push({
        ...raw,
        storeName: store.storeName,
        storeZip: store.zip,
        storeDistanceMiles: store.distanceFromGreenfieldMiles ?? null,
        hiddenPrice,
        checkedAt: new Date().toISOString(),
        discountPercent: Math.round(computeDiscountPercent(raw) ?? 0),
        markdownFlag: markdownFlag(raw.clearancePrice ?? raw.price),
        foundVia: 'manual recheck (discovery)',
      });
    }
  }
  await appendCost('recheck-items-discover', spentUsd, { itemIds, storesChecked: targetStores.length });

  if (!discovered.length) {
    console.log('\nDiscovery: s_actors did not confirm any of these itemIds as on-clearance at the named stores.');
    return;
  }
  const { items } = await mergeClearance({ newRows: discovered, meta: {} });
  console.log(`\nDiscovery: merged ${discovered.length} newly-found row(s) into data/clearance.json (now ${items.length} total active item(s)).`);
}

async function main() {
  if (!ITEM_IDS.length) {
    console.error('Set ITEM_IDS (comma-separated) -- nothing to recheck.');
    process.exitCode = 1;
    return;
  }
  console.log(`Rechecking itemId(s): ${ITEM_IDS.join(', ')} (cap ${formatUsd(COST_CAP_USD)})`);

  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const targetRows = clearance.items.filter((row) => ITEM_IDS.includes(String(row.itemId)));
  const knownItemIds = new Set(targetRows.map((row) => String(row.itemId)));
  const discoverItemIds = ITEM_IDS.filter((id) => !knownItemIds.has(id));

  if (discoverItemIds.length && DISCOVER_STORE_IDS.length) {
    await discoverNewItems(discoverItemIds);
  } else if (discoverItemIds.length) {
    console.log(
      `${discoverItemIds.length} itemId(s) have no existing row and DISCOVER_STORE_IDS wasn't set, so they'll be skipped: ${discoverItemIds.join(', ')}`
    );
  }

  if (!targetRows.length) {
    console.log('None of these itemIds currently have a row in clearance.json -- nothing to refresh.');
    return;
  }

  const stores = groupByStore(targetRows);
  console.log(`${targetRows.length} row(s) across ${stores.length} store(s).`);

  const resultsByKey = new Map();
  const checkedStoreIds = new Set();
  let spentUsd = 0;

  for (const store of stores) {
    const estimate = estimateCost({ runs: 1, storeRows: MAX_STORES_PER_CALL, productRows: store.itemIds.length * MAX_STORES_PER_CALL });
    if (spentUsd + estimate > COST_CAP_USD) {
      console.log(`Stopping: cost cap reached before store ${store.storeId} (${store.storeName}).`);
      break;
    }
    console.log(`\n[${store.storeId}] ${store.storeName} (zip ${store.zip}): checking ${store.itemIds.join(', ')}...`);
    let result;
    try {
      result = await runActor(
        {
          mode: 'stock_check',
          productIds: store.itemIds,
          zipCode: store.zip,
          maxStores: MAX_STORES_PER_CALL,
          onlyChanges: false,
          maxConcurrency: 1,
          monitorName: `hd-recheck-items-${store.storeId}-${Date.now()}`,
        },
        { retries: 2 }
      );
    } catch (err) {
      if (err.isHomeDepotBlock) {
        console.error(`BLOCKED at store ${store.storeId} (${store.storeName}): ${err.message}`);
        break;
      }
      throw err;
    }
    checkedStoreIds.add(store.storeId);
    const actualCost = result.usageTotalUsd ?? estimate;
    spentUsd += actualCost;
    const rawRows = Array.isArray(result.items) ? result.items : [];
    console.log(`  ${rawRows.length} row(s) returned, cost ${formatUsd(actualCost)} (running total ${formatUsd(spentUsd)}).`);
    for (const raw of rawRows) {
      console.log(`  --- raw row: itemId ${raw.itemId} at store ${raw.storeId} ---`);
      console.log(JSON.stringify(raw, null, 2));
      if (String(raw.storeId) !== store.storeId) continue;
      resultsByKey.set(rowKey({ itemId: raw.itemId, storeId: raw.storeId }), raw);
    }
  }

  await appendCost('recheck-items', spentUsd, { itemIds: ITEM_IDS, storesChecked: checkedStoreIds.size });

  const keptItems = [];
  const removedKeysFromDecision = new Set();
  let removedCount = 0;
  let updatedCount = 0;

  for (const row of clearance.items) {
    if (!ITEM_IDS.includes(String(row.itemId))) {
      keptItems.push(row);
      continue;
    }
    const key = rowKey(row);
    const raw = resultsByKey.get(key);
    if (!raw) {
      if (checkedStoreIds.has(String(row.storeId))) {
        console.log(`REMOVE: itemId ${row.itemId} at store ${row.storeId} (${row.storeName}) -- s_actors returned nothing for it.`);
        removedCount += 1;
        removedKeysFromDecision.add(key);
        continue;
      }
      keptItems.push(row); // store not reached (cap or block) -- leave as-is
      continue;
    }
    if (raw.isClearance !== true) {
      console.log(`REMOVE: itemId ${row.itemId} at store ${row.storeId} (${row.storeName}) -- no longer on clearance.`);
      removedCount += 1;
      removedKeysFromDecision.add(key);
      continue;
    }
    row.price = raw.price ?? row.price;
    row.clearancePrice = raw.clearancePrice ?? null;
    row.isClearance = true;
    row.url = row.url || raw.url || row.url; // backfill only -- never overwrite an existing url
    row.storeQuantity = raw.storeQuantity ?? null;
    row.inStockAtStore = raw.storeQuantity != null ? raw.storeQuantity > 0 : raw.inStockAtStore ?? row.inStockAtStore;
    row.checkedAt = new Date().toISOString();
    row.discountPercent = Math.round(computeDiscountPercent(row) ?? row.discountPercent ?? 0);
    row.markdownFlag = markdownFlag(row.clearancePrice ?? row.price);
    delete row.source;
    updatedCount += 1;
    console.log(`UPDATE: itemId ${row.itemId} at store ${row.storeId} (${row.storeName}) -- qty ${row.storeQuantity}, price ${row.clearancePrice}.`);
    keptItems.push(row);
  }

  console.log(`\n=== Recheck report ===`);
  console.log(`Updated: ${updatedCount}. Removed: ${removedCount}. Total cost: ${formatUsd(spentUsd)}.`);

  pullLatestData();
  const fresh = await loadJson(CLEARANCE_FILE, { items: [] });
  const decisionByKey = new Map(keptItems.map((r) => [rowKey(r), r]));
  const finalItems = fresh.items
    .filter((row) => !removedKeysFromDecision.has(rowKey(row)))
    .map((row) => decisionByKey.get(rowKey(row)) ?? row);

  await writeFile(
    CLEARANCE_FILE,
    JSON.stringify({ ...fresh, lastUpdated: new Date().toISOString(), itemCount: finalItems.length, items: finalItems }, null, 2)
  );
  console.log(`\nWrote ${finalItems.length} row(s) to data/clearance.json.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
