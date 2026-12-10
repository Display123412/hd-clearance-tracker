// One-off: collect every unique itemId in data/clearance.json with no
// `image` field (all of them currently come from the sian.agency fallback
// actor, before scripts/fallback-scan-store.mjs's mapRow() was fixed to
// map its thumbnail/images fields -- see that commit), run ONE s_actors
// stock_check for those itemIds at Greenfield only (zipCode 46140,
// maxStores 1), and copy the returned image to EVERY row in
// clearance.json with that itemId, at any store -- not just Greenfield's
// own row for it. Does NOT merge the stock_check response's price/stock
// data into clearance.json as new rows; it's used purely as an image
// source.
//
// COST: s_actors has no server-side cost cap (unlike the sian.agency
// actor's maxTotalChargeUsd) -- callers size the request to a budget
// using pricing.mjs's own documented worst-case rate instead (same
// pattern sku-check.mjs/watchlist-check.mjs use). One stock_check call,
// maxStores 1: estimateCost({runs: 1, storeRows: 1, productRows: N}) --
// for the ~58 itemIds on file when this was built, that's ~$0.06, well
// under the $0.15 cap. Aborts before calling if the estimate would
// exceed COST_CAP_USD instead of truncating the itemId list -- every
// missing-image item matters here, there's no "lower priority" subset to
// drop the way sku-check.mjs's nightly due-list has.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const ZIP_CODE = process.env.ZIP_CODE || '46140'; // Greenfield, IN
const MAX_STORES = 1; // Greenfield only
const COST_CAP_USD = Number(process.env.COST_CAP_USD || '0.15');

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const missingItemIds = [...new Set(clearance.items.filter((r) => !r.image).map((r) => String(r.itemId)))];

  console.log(`${clearance.items.length} total clearance row(s), ${missingItemIds.length} unique itemId(s) missing an image.`);

  if (!missingItemIds.length) {
    console.log('Nothing to backfill.');
    return;
  }

  const estimatedUsd = estimateCost({ runs: 1, storeRows: MAX_STORES, productRows: missingItemIds.length * MAX_STORES });
  console.log(`Estimated cost: ${formatUsd(estimatedUsd)} (cap ${formatUsd(COST_CAP_USD)}).`);
  if (estimatedUsd > COST_CAP_USD) {
    throw new Error(
      `Estimated cost ${formatUsd(estimatedUsd)} exceeds the ${formatUsd(COST_CAP_USD)} cap for ${missingItemIds.length} itemIds -- refusing to run. ` +
        `Raise COST_CAP_USD if this is expected, or split the itemId list.`
    );
  }

  const monitorName = `hd-image-backfill-${Date.now()}`;
  let result;
  try {
    result = await runActor(
      {
        mode: 'stock_check',
        productIds: missingItemIds,
        zipCode: ZIP_CODE,
        maxStores: MAX_STORES,
        onlyChanges: false,
        maxConcurrency: 1,
        monitorName,
      },
      { retries: 2 }
    );
  } catch (err) {
    if (err.isHomeDepotBlock) {
      console.error(`BLOCKED: ${err.message} -- nothing backfilled.`);
      await appendCost('image-backfill', null, { blocked: true });
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const rawRows = Array.isArray(result.items) ? result.items : [];
  console.log(
    `${rawRows.length} row(s) returned, cost: ${result.usageTotalUsd != null ? formatUsd(result.usageTotalUsd) : '(not reported)'}.`
  );
  await appendCost('image-backfill', result.usageTotalUsd ?? estimatedUsd, {
    itemIdsRequested: missingItemIds.length,
    itemsReturned: rawRows.length,
  });

  const imageByItemId = new Map();
  for (const row of rawRows) {
    const itemId = String(row.itemId ?? '');
    if (itemId && row.image && !imageByItemId.has(itemId)) imageByItemId.set(itemId, row.image);
  }
  console.log(`${imageByItemId.size} of ${missingItemIds.length} requested itemId(s) came back with an image.`);

  if (!imageByItemId.size) {
    console.log('No images to apply -- nothing to commit.');
    return;
  }

  pullLatestData();
  const fresh = await loadJson(CLEARANCE_FILE, { items: [] });
  let filled = 0;
  for (const row of fresh.items) {
    if (!row.image) {
      const image = imageByItemId.get(String(row.itemId));
      if (image) {
        row.image = image;
        filled += 1;
      }
    }
  }
  console.log(`Filled ${filled} row(s) across clearance.json.`);

  await writeFile(CLEARANCE_FILE, JSON.stringify(fresh, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
