// One-off: re-check every item/store pair currently in data/clearance.json
// against s_actors' own stock_check, grouped by store (one call per store,
// that store's own zip, maxStores 1), to test whether rows -- especially
// the sian.agency-sourced ones -- are actually still accurate. Prompted
// by cards showing "in stock" at a store whose own product page shows
// "Unavailable".
//
// For every row this run successfully re-checks:
//   - still on clearance -> price, clearancePrice, isClearance,
//     storeQuantity, inStockAtStore and checkedAt are overwritten with
//     the fresh s_actors result (discountPercent/markdownFlag recomputed
//     to match), and `source` is cleared -- it's s_actors-confirmed now,
//     not a fallback stand-in.
//   - no longer on clearance, or s_actors didn't return it at all for
//     that store -> the row is REMOVED.
// A row s_actors still confirms as a qty-0 clearance item is KEPT with
// storeQuantity: 0 -- the dashboard already hides qty-0 rows by default
// (see assets/app.js's "Show out of stock" filter), it isn't deleted.
//
// Cost: no per-call cap param exists for s_actors (see apify-client.mjs),
// so this sizes the request to COST_CAP_USD up front using pricing.mjs's
// worst-case rate, then tracks actual spend call-by-call and stops
// starting new stores (keeping whatever was already merged) if the next
// store's estimate would push the running total over the cap.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { pullLatestData } from './git-sync.mjs';
import { rowKey, computeDiscountPercent, markdownFlag } from './clearance-store.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const COST_CAP_USD = Number(process.env.COST_CAP_USD || '0.50');
const MAX_STORES_PER_CALL = 1; // one specific store per call, via that store's own zip

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function groupByStore(items) {
  const byStore = new Map();
  for (const row of items) {
    const storeId = String(row.storeId);
    if (!byStore.has(storeId)) byStore.set(storeId, { storeId, storeName: row.storeName, zip: row.storeZip, itemIds: new Set() });
    byStore.get(storeId).itemIds.add(String(row.itemId));
  }
  return [...byStore.values()].map((s) => ({ ...s, itemIds: [...s.itemIds] }));
}

function emptySourceStats() {
  return { matched: 0, becameZeroStock: 0, noLongerClearance: 0, notReturned: 0 };
}

async function main() {
  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const stores = groupByStore(clearance.items).sort((a, b) => b.itemIds.length - a.itemIds.length);
  const totalPairs = stores.reduce((n, s) => n + s.itemIds.length, 0);
  console.log(`${clearance.items.length} row(s) across ${stores.length} store(s) (${totalPairs} item/store pairs).`);

  const fullEstimate = stores.reduce(
    (sum, s) => sum + estimateCost({ runs: 1, storeRows: MAX_STORES_PER_CALL, productRows: s.itemIds.length * MAX_STORES_PER_CALL }),
    0
  );
  console.log(`Full-sweep estimate: ${formatUsd(fullEstimate)} (cap ${formatUsd(COST_CAP_USD)}).`);

  const resultsByKey = new Map(); // `${itemId}_${storeId}` -> raw actor row
  const checkedStoreIds = new Set();
  let spentUsd = 0;
  let storesChecked = 0;
  let stoppedEarly = null;

  for (const store of stores) {
    const estimate = estimateCost({ runs: 1, storeRows: MAX_STORES_PER_CALL, productRows: store.itemIds.length * MAX_STORES_PER_CALL });
    if (spentUsd + estimate > COST_CAP_USD) {
      stoppedEarly = `cost cap reached before store ${store.storeId} (${store.storeName})`;
      console.log(`Stopping: ${stoppedEarly}. Spent so far: ${formatUsd(spentUsd)}.`);
      break;
    }
    console.log(`\n[${store.storeId}] ${store.storeName} (zip ${store.zip}): checking ${store.itemIds.length} item(s)...`);
    const monitorName = `hd-verify-sweep-${store.storeId}-${Date.now()}`;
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
          monitorName,
        },
        { retries: 2 }
      );
    } catch (err) {
      if (err.isHomeDepotBlock) {
        stoppedEarly = `Home Depot block hit at store ${store.storeId} (${store.storeName}): ${err.message}`;
        console.error(`BLOCKED: ${stoppedEarly} -- stopping the sweep, keeping whatever was already merged.`);
        break;
      }
      throw err;
    }
    storesChecked += 1;
    checkedStoreIds.add(store.storeId);
    const actualCost = result.usageTotalUsd ?? estimate;
    spentUsd += actualCost;
    const rawRows = Array.isArray(result.items) ? result.items : [];
    console.log(`  ${rawRows.length} row(s) returned, cost ${formatUsd(actualCost)} (running total ${formatUsd(spentUsd)}).`);
    for (const raw of rawRows) {
      if (String(raw.storeId) !== store.storeId) {
        console.warn(`  Skipping row for itemId ${raw.itemId}: returned storeId ${raw.storeId} != requested ${store.storeId}.`);
        continue;
      }
      resultsByKey.set(rowKey({ itemId: raw.itemId, storeId: raw.storeId }), raw);
    }
  }

  await appendCost('verify-stock-sweep', spentUsd, { storesChecked, storesTotal: stores.length, pairsRequested: totalPairs });

  const statsBySource = { fallback: emptySourceStats(), 's_actors': emptySourceStats() };
  const keptItems = [];
  const removedKeysFromDecision = new Set();
  let removedCount = 0;

  for (const row of clearance.items) {
    const key = rowKey(row);
    const priorSource = row.source === 'fallback' ? 'fallback' : 's_actors';
    const raw = resultsByKey.get(key);

    if (!raw) {
      if (checkedStoreIds.has(String(row.storeId))) {
        // This row's store WAS reached this run, but s_actors didn't
        // return this itemId at all for it -- treat as no longer there.
        statsBySource[priorSource].notReturned += 1;
        removedCount += 1;
        removedKeysFromDecision.add(key);
        continue;
      }
      // Store never reached this run (cost cap or a block cut the sweep
      // short before it) -- leave the row exactly as-is.
      keptItems.push(row);
      continue;
    }

    statsBySource[priorSource].matched += 1;
    const newStoreQuantity = raw.storeQuantity ?? null;
    const newIsClearance = raw.isClearance === true;
    const wasInStock = row.storeQuantity !== 0;
    if (wasInStock && newStoreQuantity === 0) statsBySource[priorSource].becameZeroStock += 1;

    if (!newIsClearance) {
      statsBySource[priorSource].noLongerClearance += 1;
      removedCount += 1;
      removedKeysFromDecision.add(key);
      continue;
    }

    row.price = raw.price ?? row.price;
    row.clearancePrice = raw.clearancePrice ?? null;
    row.isClearance = true;
    row.storeQuantity = newStoreQuantity;
    row.inStockAtStore = newStoreQuantity != null ? newStoreQuantity > 0 : (raw.inStockAtStore ?? row.inStockAtStore);
    row.checkedAt = new Date().toISOString();
    row.discountPercent = Math.round(computeDiscountPercent(row) ?? row.discountPercent ?? 0);
    row.markdownFlag = markdownFlag(row.clearancePrice ?? row.price);
    delete row.source;
    keptItems.push(row);
  }

  console.log('\n=== Verification sweep report ===');
  console.log(`Stores checked: ${storesChecked}/${stores.length}${stoppedEarly ? ` (stopped early: ${stoppedEarly})` : ''}`);
  console.log(`Total cost: ${formatUsd(spentUsd)}`);
  for (const [src, s] of Object.entries(statsBySource)) {
    console.log(
      `  [${src}] matched=${s.matched}, became zero-stock=${s.becameZeroStock}, no longer clearance=${s.noLongerClearance}, not returned at all=${s.notReturned}`
    );
  }
  console.log(`Rows removed: ${removedCount}. Rows kept: ${keptItems.length} (of ${clearance.items.length} before the sweep).`);

  pullLatestData();
  const fresh = await loadJson(CLEARANCE_FILE, { items: [] });
  // Re-apply the same keep/remove/update decisions against whatever is
  // live now (pullLatestData may have fetched rows this run never
  // touched) -- a row this sweep didn't decide on stays exactly as fresh
  // pulled it; one it decided to update is swapped in by key; one it
  // decided to remove is dropped.
  const decisionByKey = new Map(keptItems.map((r) => [rowKey(r), r]));
  const finalItems = fresh.items
    .filter((row) => !removedKeysFromDecision.has(rowKey(row)))
    .map((row) => decisionByKey.get(rowKey(row)) ?? row);

  await writeFile(
    CLEARANCE_FILE,
    JSON.stringify(
      {
        ...fresh,
        lastUpdated: new Date().toISOString(),
        itemCount: finalItems.length,
        items: finalItems,
      },
      null,
      2
    )
  );
  console.log(`\nWrote ${finalItems.length} row(s) to data/clearance.json.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
