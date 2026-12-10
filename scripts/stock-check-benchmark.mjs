#!/usr/bin/env node
// STAGED, NOT YET RUN (as of 2026-12-08).
//
// The decisive test ahead of Method A/B: does stock_check mode (not the
// website, not search-mode's facet) actually see the deep in-store
// clearance price for the 14 Scavenger-benchmark SKUs, at the exact
// stores Scavenger reported them at? We already know stock_check CAN see
// prices the website hides (it returned the Ryobi brush's in-store
// clearance price this session even though the public PDP didn't show
// it) -- this finds out whether that holds for these 14 specific items.
//
// Gate before running: data/scan-status.json must show
// { "daily-scan": { "blocked": false } } from the next scheduled run.
// ~20 stock_check events across 8 runActor calls (one per distinct
// target store, each call carrying only the items Scavenger listed at
// that store) -- at $0.001/event that's about 2 cents, trivial, but each
// call is still a live Home Depot request and should only run once
// Home Depot confirms it isn't blocking.
//
// Item IDs below were hand-resolved live (storeSku -> Home Depot's own
// PDP "Internet #") on 2026-12-08, not guessed -- see docs/scale-plan.md
// "Benchmark decisive test" for the full mapping and notes (one lookup,
// the Rubbermaid swing-top can, hit repeated 403s on the direct /s/{sku}
// URL specifically -- worked fine via the on-site search box instead,
// and other lookups and the homepage loaded normally throughout, so this
// looked like a flaky/query-specific glitch, not a renewed sitewide
// block; worth a quick recheck before trusting it push-button).
//
// stock_check mode takes zipCode + maxStores, NOT storeIds (that's
// search-mode only -- see scripts/stock-check.mjs and
// scripts/watchlist-check.mjs for the established pattern). Each target
// store's own zip + maxStores:1 pins the check to that one store.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { formatUsd } from './pricing.mjs';

const BENCHMARK_RESULT_FILE = path.join(import.meta.dirname, '..', 'data', 'benchmark-result.json');
// "Most of the 14" (scripts/check-sku-checker-enabled.mjs's gate for the
// rolling sku-check) = a clear majority, i.e. at least 8 of 14.
const PASS_THRESHOLD_ITEMS = 8;

// One entry per Scavenger-reported SKU. `stores` lists every store
// Scavenger showed it at; Polyblend #640 (no store given in the original
// ask) is checked at the same 3 stores as its sibling #381 grout plus
// Greenfield as a baseline -- an assumption, flagged here, not a given.
const BENCHMARK_ITEMS = [
  { label: 'Vigoro Weed & Feed', storeSku: '1000030949', itemId: '204750010', expectedPrice: 5.93, stores: ['Crawfordsville'] },
  { label: 'Polyblend #381 grout', storeSku: '1005399877', itemId: '313291666', expectedPrice: 2.0, stores: ['Greenwood', 'Noblesville', 'Castleton'] },
  { label: 'HDX spray paint', storeSku: '1007607442', itemId: '320161374', expectedPrice: 0.3, stores: ['Post Road'] },
  { label: 'DeWalt hedge sweep', storeSku: '1012707432', itemId: '331965408', expectedPrice: 2.0, stores: ['Greenwood'] },
  { label: 'KHD degreaser', storeSku: '175525', itemId: '316351120', expectedPrice: 1.3, stores: ['Noblesville', 'Carmel'] },
  { label: 'Polyblend #640 grout', storeSku: '1005417436', itemId: '313027611', expectedPrice: 2.0, stores: ['Greenwood', 'Noblesville', 'Castleton', 'Greenfield'] },
  { label: 'Rubbermaid 14 gal bin', storeSku: '106461', itemId: '303656324', expectedPrice: 3.0, stores: ['Greenwood'] },
  { label: 'Core Gear grease gun', storeSku: '1007725347', itemId: '320272711', expectedPrice: 4.0, stores: ['Crawfordsville'] },
  { label: 'Henry bond enhancer', storeSku: '514760', itemId: '100115771', expectedPrice: 1.2, stores: ['Southport'] },
  { label: 'Rubbermaid deskside bin', storeSku: '1004512160', itemId: '309841363', expectedPrice: 1.5, stores: ['Post Road'] },
  { label: 'Hampton Bay lantern', storeSku: '1006572535', itemId: '317431809', expectedPrice: 4.2, stores: ['Castleton'] },
  { label: 'Pennzoil 5W-30 1 Qt.', storeSku: '1000032520', itemId: '204786793', expectedPrice: 0.85, stores: ['Greenfield'] },
  { label: 'Pennzoil 10W-30 5 Qt.', storeSku: '1001863327', itemId: '300646487', expectedPrice: 2.94, stores: ['Greenfield'] },
  { label: 'Rubbermaid swing-top can', storeSku: '1008292837', itemId: '321942409', expectedPrice: 2.1, stores: ['Noblesville'] },
];

// Hand-verified 2026-12-08 from data/stores.json -- each store's own zip,
// used with maxStores:1 to pin a stock_check call to exactly that store.
const STORE_ZIPS = {
  Crawfordsville: '47933',
  Greenwood: '46143',
  Noblesville: '46060',
  Castleton: '46256',
  Carmel: '46032',
  Southport: '46237',
  'Post Road': '46219',
  Greenfield: '46140',
};

function groupByStore() {
  const byStore = new Map();
  for (const item of BENCHMARK_ITEMS) {
    for (const store of item.stores) {
      if (!byStore.has(store)) byStore.set(store, new Set());
      byStore.get(store).add(item.itemId);
    }
  }
  return byStore;
}

async function main() {
  const byStore = groupByStore();
  console.log(`Benchmark decisive test: ${BENCHMARK_ITEMS.length} item(s) across ${byStore.size} store(s), stock_check mode.`);

  const rowsByItemStore = new Map(); // `${itemId}|${store}` -> row
  let totalCostUsd = 0;
  let costKnown = true;

  for (const [store, itemIdSet] of byStore) {
    const zipCode = STORE_ZIPS[store];
    const productIds = [...itemIdSet];
    console.log(`\n-- ${store} (zip ${zipCode}): ${productIds.length} item(s) --`);

    const monitorName = `hd-benchmark-${Date.now()}`;
    const result = await runActor(
      {
        mode: 'stock_check',
        productIds,
        zipCode,
        maxStores: 1,
        onlyChanges: false,
        maxConcurrency: 1,
        monitorName,
      },
      { retries: 1 } // no automatic retry -- a block on any call should surface immediately, not spend a second attempt on the same block
    );
    const rows = Array.isArray(result.items) ? result.items : [];
    if (typeof result.usageTotalUsd === 'number') totalCostUsd += result.usageTotalUsd;
    else costKnown = false;
    console.log(`  ${rows.length} row(s) returned${typeof result.usageTotalUsd === 'number' ? `, ${formatUsd(result.usageTotalUsd)}` : ''}`);

    for (const row of rows) {
      rowsByItemStore.set(`${row.itemId}|${store}`, row);
    }
  }

  console.log('\n========== BENCHMARK RESULTS ==========\n');
  let sawClearanceCount = 0;
  let sawRegularOnlyCount = 0;
  let noRowCount = 0;
  let itemsPassed = 0;
  const perItem = [];

  for (const item of BENCHMARK_ITEMS) {
    let itemSawClearance = false;
    for (const store of item.stores) {
      const row = rowsByItemStore.get(`${item.itemId}|${store}`);
      console.log(`${item.label} (SKU ${item.storeSku}, itemId ${item.itemId}) @ ${store} -- Scavenger: $${item.expectedPrice}`);
      if (!row) {
        console.log('  NO ROW RETURNED (not found / not stocked there per stock_check)');
        noRowCount += 1;
      } else {
        console.log(
          JSON.stringify(
            {
              price: row.price,
              regularPrice: row.regularPrice,
              clearancePrice: row.clearancePrice,
              isClearance: row.isClearance,
              discountPercent: row.discountPercent,
              storeQuantity: row.storeQuantity,
              inStockAtStore: row.inStockAtStore,
            },
            null,
            2
          )
        );
        if (row.isClearance || (row.clearancePrice != null && row.clearancePrice < (row.regularPrice ?? Infinity))) {
          sawClearanceCount += 1;
          itemSawClearance = true;
        } else {
          sawRegularOnlyCount += 1;
        }
      }
      console.log('');
    }
    if (itemSawClearance) itemsPassed += 1;
    perItem.push({ label: item.label, itemId: item.itemId, sawClearancePrice: itemSawClearance });
  }

  console.log('========== VERDICT ==========');
  console.log(`${sawClearanceCount} item/store pair(s) where stock_check returned a real clearance price.`);
  console.log(`${sawRegularOnlyCount} item/store pair(s) where stock_check returned only the regular/online price.`);
  console.log(`${noRowCount} item/store pair(s) with no row at all.`);
  console.log(`${itemsPassed}/${BENCHMARK_ITEMS.length} ITEMS (not pairs) showed a real clearance price at at least one of their listed stores.`);
  const passed = itemsPassed >= PASS_THRESHOLD_ITEMS;
  console.log(
    passed
      ? `PASS (>= ${PASS_THRESHOLD_ITEMS}/${BENCHMARK_ITEMS.length}): stock_check sees these clearance prices -- the website gap does not matter. Method B (sitemap + stock_check) is the path to build on. The rolling sku-checker (scripts/sku-check.mjs) can now be turned on.`
      : `FAIL (< ${PASS_THRESHOLD_ITEMS}/${BENCHMARK_ITEMS.length}): stock_check mostly does NOT see these clearance prices either -- Scavenger is reading a data source this actor cannot reach (see docs/scale-plan.md for what to try next, e.g. the mobile-app in-store-scan API). The rolling sku-checker stays off.`
  );
  console.log(costKnown ? `\nTotal actual Apify cost: ${formatUsd(totalCostUsd)}` : '\nTotal cost unknown (at least one run did not report usageTotalUsd).');

  await writeFile(
    BENCHMARK_RESULT_FILE,
    JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        itemsTotal: BENCHMARK_ITEMS.length,
        itemsPassed,
        passThresholdItems: PASS_THRESHOLD_ITEMS,
        passed,
        pairsSawClearance: sawClearanceCount,
        pairsRegularOnly: sawRegularOnlyCount,
        pairsNoRow: noRowCount,
        totalCostUsd: costKnown ? totalCostUsd : null,
        perItem,
      },
      null,
      2
    )
  );
  console.log(`\nWrote data/benchmark-result.json (passed: ${passed}) -- scripts/check-sku-checker-enabled.mjs reads this.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
