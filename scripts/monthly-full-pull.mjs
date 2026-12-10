// Monthly full-category sweep, Greenfield only, via sian.agency (NOT
// s_actors -- same actor and run->poll->fetch-dataset pattern as
// scripts/fallback-scan-store.mjs, just pointed at one category facet at
// a time instead of the sitewide one). Built 2026-12-10 per owner's
// request, planned to start Jan 6 2027 (see
// .github/workflows/monthly-full-pull.yml's cron -- it simply can't fire
// before then, so there's no separate date gate needed here).
//
// WHY THIS EXISTS: the primary scans (scan-clearance.mjs) and the
// sku-check/watchlist-check rolling checks only ever re-confirm SKUs
// already on the watchlist or returned by the sitewide/Big-Ticket facet
// searches. A markdown that never surfaced in any of those (e.g. a
// Big-Ticket item that was full price every time the weekly Sunday scan
// ran, then dropped mid-week) would never be caught by anything else this
// project runs. One category-by-category full pull at Greenfield --
// Flooring + every Big Ticket category (getBigTicketCategories(), which
// by Jan 6 includes all 24: the original 5 plus the 19 added alongside
// this script -- see categories.mjs) -- catches that case once a month.
// Greenfield only (not all 8 local stores): the point is catching a
// MISSED CATEGORY, not re-confirming store coverage, so one store is
// enough, and it keeps the monthly cost to a fraction of the $10 cap.
//
// COST CAP: $10/month (owner-set). Each category call is itself capped at
// MAX_TOTAL_CHARGE_USD_PER_CATEGORY (default $0.40, same per-call-cap
// pattern as fallback-scan-store.mjs's $0.45/store), and this script also
// stops BEFORE starting the next category once actual cumulative spend
// this run has already reached TOTAL_CAP_USD (default $10) -- so a string
// of categories that each spent near their own cap can't blow past the
// real ceiling, even though 24 categories x $0.40 = $9.60 is already
// under it with headroom.
import path from 'node:path';
import { mergeClearance, computeDiscountPercent, markdownFlag, loadJson } from './clearance-store.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { appendCost } from './cost-log.mjs';
import { pullLatestData } from './git-sync.mjs';
import { getBigTicketCategories } from './categories.mjs';

const ACTOR = 'sian.agency~home-depot-product-scraper';
const API = 'https://api.apify.com/v2';
const MIN_DISCOUNT_PERCENT = 60; // match the main sitewide scan's bar (Big Ticket rows get the lower 30% bar below)
const MIN_DISCOUNT_PERCENT_BIG_TICKET = 30;
const STORES_FILE = path.join(import.meta.dirname, '..', 'data', 'stores.json');
const GREENFIELD_STORE_ID = '2026';

const HOMEDEPOT_BLOCK_RE = /Home Depot is (?:refusing requests|not answering) right now/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Extracts the N-code nav param (e.g. "5yc1vZc3piZ7Zbwo6v") this actor
// wants from one of categories.mjs's full clearance-facet URLs.
function navParamFromUrl(url) {
  const m = /\/N-([^/?]+)/.exec(url);
  if (!m) throw new Error(`Could not parse an N- nav param out of URL: ${url}`);
  return m[1];
}

// Flooring + every current Big Ticket category -- Flooring is already
// one of the original 5 Big Ticket categories (see categories.mjs), so
// once getBigTicketCategories() is past its Jan 6 expansion date this is
// just all 24 of them: the 5 original (Flooring included) plus the 19
// new ones.
function monthlyPullCategories() {
  return getBigTicketCategories();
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

async function runActorForCategory(navParam, maxTotalChargeUsd, token) {
  const run = await apiCall(`/acts/${ACTOR}/runs`, {
    token,
    method: 'POST',
    query: { maxTotalChargeUsd: String(maxTotalChargeUsd) },
    body: {
      keywords: [],
      navParams: [navParam],
      scrapeMode: 'overview',
      storeId: GREENFIELD_STORE_ID,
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

function mapRow(raw, store, department, isBigTicket) {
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
    // The category this call targeted, not raw.department -- a narrow
    // single-category facet pull means we already know it, and this
    // avoids depending on this actor's overview mode ever reporting its
    // own department field for every row (see fallback-scan-store.mjs's
    // mapRow, which does trust raw.department since it searches sitewide).
    department,
    image: raw.thumbnail || (Array.isArray(raw.images) && raw.images[0]) || null,
    isBigTicket,
    checkedAt: new Date().toISOString(),
    foundVia: 'monthly full pull',
    source: 'monthly-full-pull',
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
  const perCategoryCapUsd = Number(process.env.MAX_TOTAL_CHARGE_USD_PER_CATEGORY || '0.40');
  const totalCapUsd = Number(process.env.TOTAL_CAP_USD || '10');
  const pauseSec = Number(process.env.PAUSE_SEC || '60');

  const storesData = await loadJson(STORES_FILE, { stores: [] });
  const store = (storesData.stores || []).find((s) => String(s.storeId) === GREENFIELD_STORE_ID);
  if (!store) throw new Error(`Greenfield (store ${GREENFIELD_STORE_ID}) not found in data/stores.json`);

  const categories = monthlyPullCategories();
  console.log(
    `Monthly full pull: ${categories.length} categor${categories.length === 1 ? 'y' : 'ies'} at ${store.storeName}, ` +
      `$${perCategoryCapUsd.toFixed(2)}/category cap, $${totalCapUsd.toFixed(2)} total cap.`
  );

  const isExcludedRow = await loadExcludeMatcher();
  const bigTicketDepartments = new Set(getBigTicketCategories().map((c) => c.department));

  let totalSpentUsd = 0;
  for (const category of categories) {
    if (totalSpentUsd >= totalCapUsd) {
      console.log(
        `::warning::Stopping before "${category.department}" -- $${totalSpentUsd.toFixed(2)} already spent this run ` +
          `reaches the $${totalCapUsd.toFixed(2)} total cap.`
      );
      break;
    }

    console.log(`::group::${category.department}`);
    const navParam = navParamFromUrl(category.url);
    const isBigTicket = bigTicketDepartments.has(category.department);

    let result;
    try {
      result = await runActorForCategory(navParam, perCategoryCapUsd, token);
    } catch (err) {
      console.error(`${category.department}: ${err.message}`);
      console.log('::endgroup::');
      continue;
    }

    console.log(
      `Items returned: ${result.items.length}, cost: ${result.costUsd != null ? `$${result.costUsd}` : '(not reported)'}, ` +
        `blocked: ${result.blocked ? 'YES' : 'no'}`
    );
    if (result.statusMessage) console.log(`Status message: ${result.statusMessage}`);

    await appendCost('monthly-full-pull', result.costUsd, {
      department: category.department,
      storeId: GREENFIELD_STORE_ID,
      storeName: store.storeName,
      itemsReturned: result.items.length,
      blocked: result.blocked,
    });
    if (result.costUsd != null) totalSpentUsd += result.costUsd;

    if (!result.blocked && result.items.length > 0) {
      const mappedWithExcluded = result.items.map((raw) => mapRow(raw, store, category.department, isBigTicket));
      const mapped = mappedWithExcluded.filter((row) => !isExcludedRow(row));
      const excludedCount = mappedWithExcluded.length - mapped.length;
      if (excludedCount > 0) {
        console.log(`Excluded ${excludedCount} item(s) matching data/exclude.json (fasteners etc.).`);
      }
      const threshold = isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
      const qualifying = mapped.filter((row) => {
        const discount = computeDiscountPercent(row);
        return discount != null && discount >= threshold;
      });
      console.log(`${qualifying.length} of ${mapped.length} items at ${threshold}%+ off -- merging into clearance.json.`);

      pullLatestData();

      const watchlist = await loadWatchlist();
      const nowIso = new Date().toISOString();
      for (const row of mapped) {
        recordSeen(watchlist, row.itemId, 'monthly full pull', nowIso, {
          storeId: row.storeId,
          discountPercent: computeDiscountPercent(row),
          isBigTicket,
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
    } else {
      console.log('No usable data for this category this run -- nothing to merge.');
    }

    console.log('::endgroup::');

    if (category !== categories[categories.length - 1]) {
      console.log(`Pausing ${pauseSec}s before the next category...`);
      await sleep(pauseSec * 1000);
    }
  }

  console.log(`Monthly full pull done. Total spent this run: $${totalSpentUsd.toFixed(2)} of $${totalCapUsd.toFixed(2)} cap.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
