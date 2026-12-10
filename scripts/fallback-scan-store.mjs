// One-store sian.agency pull for the automatic fallback (see
// .github/workflows/scan.yml's fallback-scan job and
// scripts/check-fallback-needed.mjs for when this fires). Mirrors the
// async run -> poll -> fetch-dataset pattern already used for
// s_actors/home-depot-scraper (scripts/apify-client.mjs), and proven
// against this specific actor during the 2026-12-09/10 manual tests
// (scripts/test-alt-actor.mjs) -- not shared code with either of those:
// this is a different actor with its own input/output shape, and its
// own much smaller one-store-per-call scope.
//
// Only runs when s_actors has been blocked 3+ days running. A stand-in,
// not a replacement: rows it writes are tagged source: "fallback" so
// they're visibly distinct from the primary scan's rows, and it
// deliberately never prunes via mergeClearance -- a single store's
// partial substitute shouldn't declare anything at that store "gone".
import path from 'node:path';
import { mergeClearance, computeDiscountPercent, markdownFlag, loadJson } from './clearance-store.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { appendCost } from './cost-log.mjs';
import { pullLatestData } from './git-sync.mjs';

const ACTOR = 'sian.agency~home-depot-product-scraper';
const API = 'https://api.apify.com/v2';
const SITEWIDE_CLEARANCE_NAV_PARAM = '5yc1vZ7Zbwo6v'; // same N-5yc1vZ7Zbwo6v facet as scripts/categories.mjs
const MIN_DISCOUNT_PERCENT = 60; // match the main sitewide scan's bar
const STORES_FILE = path.join(import.meta.dirname, '..', 'data', 'stores.json');

const HOMEDEPOT_BLOCK_RE = /Home Depot is (?:refusing requests|not answering) right now/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiCall(apiPath, { token, method = 'GET', body, query = {} } = {}) {
  const qs = new URLSearchParams({ token, ...query });
  const url = `${API}${apiPath}?${qs.toString()}`;
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (HTTP ${res.status}): ${text.slice(0, 500)}`);
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.error || text;
    const err = new Error(`HTTP ${res.status}: ${JSON.stringify(msg).slice(0, 500)}`);
    err.httpStatus = res.status;
    throw err;
  }
  return json.data ?? json;
}

async function runActorForStore(storeId, maxTotalChargeUsd, token) {
  const run = await apiCall(`/acts/${ACTOR}/runs`, {
    token,
    method: 'POST',
    query: { maxTotalChargeUsd: String(maxTotalChargeUsd) },
    body: {
      keywords: [],
      navParams: [SITEWIDE_CLEARANCE_NAV_PARAM],
      scrapeMode: 'overview',
      storeId: String(storeId),
      maxResults: 2000,
    },
  });

  const startedAt = Date.now();
  const POLL_INTERVAL_MS = 5000;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000;
  let finished = run;
  while (!['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(finished.status)) {
    if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for run ${run.id} (last status: ${finished.status})`);
    }
    await sleep(POLL_INTERVAL_MS);
    finished = await apiCall(`/actor-runs/${run.id}`, { token });
  }

  const costUsd = finished.usageTotalUsd ?? null;
  const blocked = HOMEDEPOT_BLOCK_RE.test(finished.statusMessage || '');

  if (finished.status !== 'SUCCEEDED') {
    return { items: [], costUsd, blocked, statusMessage: finished.statusMessage || null };
  }

  const items = await apiCall(`/datasets/${finished.defaultDatasetId}/items`, { token });
  return { items, costUsd, blocked, statusMessage: finished.statusMessage || null };
}

function mapRow(raw, store) {
  const itemId = String(raw.item_id ?? raw.itemId ?? raw.parent_id ?? '');
  const row = {
    type: 'product',
    itemId,
    title: raw.productTitle || raw.title || null,
    brand: raw.brand || null,
    model: raw.model_number || raw.model || null,
    storeSku: raw.store_sku != null ? String(raw.store_sku) : null,
    price: raw.price ?? null,
    regularPrice: raw.original_price ?? raw.price ?? null,
    clearancePrice: raw.clearance_price ?? null,
    isClearance: raw.clearance_price != null,
    storeQuantity: raw.store_quantity ?? null,
    inStockAtStore: raw.in_stock ?? null,
    storeId: String(store.storeId),
    storeName: store.storeName,
    storeCity: store.city,
    storeState: store.state,
    storeZip: store.zip,
    storeDistanceMiles: store.distanceFromGreenfieldMiles ?? null,
    department: raw.department || null,
    // sian.agency's own output schema: thumbnail is the primary image field
    // (present even in overview mode), images[] is the fallback array --
    // s_actors rows get an "image" field for free via raw actor output, but
    // this actor's output has no such field, which is why "Verified today"
    // (fallback-sourced) rows showed no image at all until this mapping.
    image: raw.thumbnail || (Array.isArray(raw.images) && raw.images[0]) || null,
    isBigTicket: false,
    checkedAt: new Date().toISOString(),
    foundVia: 'fallback scan',
    source: 'fallback',
  };
  row.discountPercent = Math.round(computeDiscountPercent(row) ?? 0);
  const clearancePrice = row.clearancePrice ?? row.price;
  row.markdownFlag = markdownFlag(clearancePrice);
  row.dollarSaved =
    row.regularPrice != null && clearancePrice != null ? Math.round((row.regularPrice - clearancePrice) * 100) / 100 : null;
  return row;
}

async function main() {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN env var is required');
  const storeId = process.env.STORE_ID;
  if (!storeId) throw new Error('STORE_ID env var is required');
  const maxTotalChargeUsd = Number(process.env.MAX_TOTAL_CHARGE_USD || '0.45');

  const storesData = await loadJson(STORES_FILE, { stores: [] });
  const store = (storesData.stores || []).find((s) => String(s.storeId) === String(storeId));
  if (!store) throw new Error(`Store ${storeId} not found in data/stores.json`);

  console.log(`Fallback scan: store ${storeId} (${store.storeName}), cap $${maxTotalChargeUsd.toFixed(2)}`);

  let result;
  try {
    result = await runActorForStore(storeId, maxTotalChargeUsd, token);
  } catch (err) {
    if (err.httpStatus === 400) {
      console.log(`Run refused before starting (HTTP 400): ${err.message} -- nothing spent.`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  console.log(
    `Items returned: ${result.items.length}, cost: ${result.costUsd != null ? `$${result.costUsd}` : '(not reported)'}, ` +
      `blocked: ${result.blocked ? 'YES' : 'no'}`
  );
  if (result.statusMessage) console.log(`Status message: ${result.statusMessage}`);

  // Logged every run (not just the first) so cost-log.json builds up a
  // real track record of this actor's per-store cost over time -- the
  // $0.40/store planning estimate was based on one sample.
  await appendCost('fallback-scan', result.costUsd, {
    storeId: String(storeId),
    storeName: store.storeName,
    itemsReturned: result.items.length,
    blocked: result.blocked,
  });

  if (result.blocked || result.items.length === 0) {
    console.log('No usable data from this store this run -- nothing to merge.');
    return;
  }

  const mappedWithExcluded = result.items.map((raw) => mapRow(raw, store));
  const isExcludedRow = await loadExcludeMatcher();
  const mapped = mappedWithExcluded.filter((row) => !isExcludedRow(row));
  const excludedCount = mappedWithExcluded.length - mapped.length;
  if (excludedCount > 0) {
    console.log(`Excluded ${excludedCount} item(s) matching data/exclude.json (fasteners etc.).`);
  }
  const qualifying = mapped.filter((row) => {
    const discount = computeDiscountPercent(row);
    return discount != null && discount >= MIN_DISCOUNT_PERCENT;
  });

  console.log(`${qualifying.length} of ${mapped.length} items at ${MIN_DISCOUNT_PERCENT}%+ off -- merging into clearance.json.`);

  pullLatestData();

  // Feed the watchlist with EVERY item this store's In-Store Clearance
  // facet pull saw (not just the 60%+ qualifying ones) -- same policy as
  // scan-clearance.mjs's own local/big-ticket scans, so a SKU only ever
  // seen via the fallback still permanently joins High tier in
  // scripts/build-sku-list.mjs's buildHighTier(), rather than depending
  // on clearance.json still holding the row later (clearance.json can
  // prune a row; the watchlist never does on its own).
  const watchlist = await loadWatchlist();
  const nowIso = new Date().toISOString();
  for (const row of mapped) {
    recordSeen(watchlist, row.itemId, 'fallback scan', nowIso, {
      storeId: row.storeId,
      discountPercent: computeDiscountPercent(row),
      isBigTicket: row.isBigTicket === true,
    });
  }
  pruneStale(watchlist, nowIso);
  await saveWatchlist(watchlist);

  const { priceDroppedCount, newThisWeekCount, skippedConfirmed } = await mergeClearance({
    newRows: qualifying,
    prune: null,
    protectConfirmedRows: true,
  });
  console.log(
    `Merged. priceDropped=${priceDroppedCount}, newThisWeek=${newThisWeekCount}` +
      (skippedConfirmed ? `, skipped ${skippedConfirmed} row(s) already s_actors-confirmed` : '')
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
