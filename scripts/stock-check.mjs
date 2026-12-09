#!/usr/bin/env node
// Diagnostic: stock_check mode on specific item IDs at specific store(s).
// Ground-truth tool for "does the actor actually see in-store clearance
// pricing, or only the online list price" -- run this before trusting
// search-mode results at scale.
import { runActor } from './apify-client.mjs';

const productIds = (process.env.PRODUCT_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const zipCode = process.env.ZIP_CODE || '46140';
const maxStores = Number(process.env.MAX_STORES || 1);

async function main() {
  if (!productIds.length) {
    throw new Error('No product IDs given (set PRODUCT_IDS, comma-separated item IDs or product URLs).');
  }

  const monitorName = `hd-stock-check-${Date.now()}`; // fresh every run -- this is a ground-truth check, not a tracked monitor
  console.log(
    `Checking ${productIds.length} product(s) near ${zipCode}, maxStores=${maxStores}, monitor="${monitorName}"`
  );

  const result = await runActor({
    mode: 'stock_check',
    productIds,
    zipCode,
    maxStores,
    onlyChanges: false,
    maxConcurrency: 1,
    monitorName,
  });

  const items = Array.isArray(result.items) ? result.items : [];
  console.log(`\n${items.length} row(s) returned\n`);

  for (const it of items) {
    console.log(
      JSON.stringify(
        {
          itemId: it.itemId,
          title: it.title,
          storeId: it.storeId,
          storeName: it.storeName,
          price: it.price,
          regularPrice: it.regularPrice,
          clearancePrice: it.clearancePrice,
          isClearance: it.isClearance,
          discountPercent: it.discountPercent,
          storeQuantity: it.storeQuantity,
          inStockAtStore: it.inStockAtStore,
        },
        null,
        2
      )
    );
  }

  if (!items.length) {
    console.log('No rows returned at all -- check the product IDs and that the store has them listed.');
  }

  if (typeof result.usageTotalUsd === 'number') {
    console.log(`\nActual Apify cost for this check: $${result.usageTotalUsd.toFixed(4)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
