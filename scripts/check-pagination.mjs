#!/usr/bin/env node
// Diagnostic: run one search-mode call against a single category/store and
// report how many rows actually came back, plus the charged event counts --
// used to verify the actor isn't silently truncating to the facet page's
// first page when a category has many results.
import { runActor } from './apify-client.mjs';

const categoryUrl = process.env.CATEGORY_URL;
const storeIds = (process.env.STORE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const maxProductsPerSearch = Number(process.env.MAX_PRODUCTS_PER_SEARCH || 500);
const onlyClearance = String(process.env.ONLY_CLEARANCE ?? 'true').toLowerCase() !== 'false';

async function main() {
  if (!categoryUrl) throw new Error('No CATEGORY_URL given');
  if (!storeIds.length) throw new Error('No STORE_IDS given');

  const monitorName = `hd-pagination-check-${Date.now()}`;
  console.log(`Checking ${categoryUrl} at store(s) ${storeIds.join(',')}, maxProductsPerSearch=${maxProductsPerSearch}`);

  const result = await runActor(
    {
      mode: 'search',
      categoryUrls: [categoryUrl],
      storeIds,
      maxProductsPerSearch,
      onlyClearance,
      minDiscountPercent: 0,
      onlyChanges: false,
      monitorName,
      maxConcurrency: 5,
      timeoutSecs: 600,
    },
    { retries: 2 }
  );

  const items = Array.isArray(result.items) ? result.items : [];
  console.log(`\n${items.length} row(s) returned (across ${storeIds.length} store(s))`);
  console.log(`chargedEventCounts: ${JSON.stringify(result.chargedEventCounts)}`);
  if (typeof result.usageTotalUsd === 'number') console.log(`usageTotalUsd: $${result.usageTotalUsd}`);

  const byStore = new Map();
  for (const it of items) {
    const key = `${it.storeId} (${it.storeName})`;
    if (!byStore.has(key)) byStore.set(key, []);
    byStore.get(key).push(
      `${it.itemId} isClearance=${it.isClearance} isSpecialBuy=${it.isSpecialBuy} ${it.title} ($${it.clearancePrice ?? it.price})`
    );
  }
  for (const [store, rows] of byStore) {
    console.log(`\n${store}: ${rows.length} item(s)`);
    for (const r of rows) console.log(`  ${r}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
