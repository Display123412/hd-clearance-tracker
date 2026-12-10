// ONE-OFF test of the "sian.agency/home-depot-product-scraper" actor as a
// possible fallback for "s_actors/home-depot-scraper", which has been
// blocked by Home Depot's anti-bot defense since ~2026-12-07 13:10 UTC.
// NOT wired into the regular scan pipeline -- this is a single manual
// check, run via its own workflow_dispatch-only workflow
// (.github/workflows/test-alt-actor.yml), never on a schedule.
//
// Hard-capped via Apify's own maxTotalChargeUsd query param (this actor is
// Pay-Per-Event billed: ~$0.005-$0.006/product in Overview mode on the
// free tier, lower on paid plans, plus a small per-run-start fee). If this
// actor's own minimum allowed cap is above our $0.25 ceiling, Apify
// refuses to start the run at all (a 400 response) rather than silently
// ignoring the cap -- so either we get data within budget, or we spend
// nothing and find out the floor.
//
// Target: Greenfield, IN (storeId 2026), the sitewide "In-Store Clearance"
// category -- same N- nav param already used as SITEWIDE_CLEARANCE_URL in
// scripts/categories.mjs, just passed as this actor's own navParams input
// instead of a full category URL.
//
// 2026-12-10 corrected retest: the first attempt also returned the
// actor's DEFAULT keywords:["cordless drill"] because that field was left
// out of the input instead of explicitly emptied -- all 48 items that run
// returned were cordless-drill products, not clearance. Fixed by passing
// keywords: [] here so only the navParams clearance search runs.
const ACTOR = 'sian.agency~home-depot-product-scraper';
const API = 'https://api.apify.com/v2';
const MAX_TOTAL_CHARGE_USD = 0.25;
const STORE_ID = '2026';
const SITEWIDE_CLEARANCE_NAV_PARAM = '5yc1vZ7Zbwo6v'; // from N-5yc1vZ7Zbwo6v in categories.mjs

// Known reference items at Greenfield, to confirm this actor's data lines
// up with what we already trust. { label, storeSku, itemId, prior }
const CHECK_ITEMS = [
  {
    label: 'Ryobi EZClean brush',
    storeSku: '1009030808',
    itemId: '323015158',
    prior: 'clearance.json 2026-12-07 11:22 UTC (pre-block): price $4.99, reg $49.97, 90% off, onlineQty 9',
  },
  {
    label: 'Pennzoil 5W-30 1 Qt.',
    storeSku: '1000032520',
    itemId: '204786793',
    prior: 'stock-check-benchmark.mjs fixture: expectedPrice $0.85',
  },
  {
    label: 'Pennzoil 10W-30 5 Qt.',
    storeSku: '1001863327',
    itemId: '300646487',
    prior: 'stock-check-benchmark.mjs fixture: expectedPrice $2.94',
  },
];

const HOMEDEPOT_BLOCK_RE = /Home Depot is (?:refusing requests|not answering) right now/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiCall(path, { token, method = 'GET', body, query = {} } = {}) {
  const qs = new URLSearchParams({ token, ...query });
  const url = `${API}${path}?${qs.toString()}`;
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
    err.body = json;
    throw err;
  }
  return json.data ?? json;
}

function findItem(items, { storeSku, itemId }) {
  return items.find(
    (it) =>
      String(it.item_id ?? it.itemId ?? it.parent_id ?? '') === itemId ||
      String(it.store_sku ?? it.storeSku ?? '') === storeSku
  );
}

async function main() {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN env var is required');

  console.log(`Starting CORRECTED test run against ${ACTOR}`);
  console.log(`  store: ${STORE_ID} (Greenfield, IN)`);
  console.log(`  keywords: [] (explicitly emptied -- this was the bug last time)`);
  console.log(`  navParams: ["${SITEWIDE_CLEARANCE_NAV_PARAM}"] (sitewide In-Store Clearance)`);
  console.log(`  cap: $${MAX_TOTAL_CHARGE_USD.toFixed(2)} (maxTotalChargeUsd)`);

  let run;
  const startedAt = Date.now();
  try {
    run = await apiCall(`/acts/${ACTOR}/runs`, {
      token,
      method: 'POST',
      query: { maxTotalChargeUsd: String(MAX_TOTAL_CHARGE_USD) },
      body: {
        keywords: [],
        navParams: [SITEWIDE_CLEARANCE_NAV_PARAM],
        scrapeMode: 'overview',
        storeId: STORE_ID,
        maxResults: 1000,
      },
    });
  } catch (err) {
    if (err.httpStatus === 400) {
      console.log('\nRESULT: Run was REFUSED before it started (HTTP 400) -- nothing was spent.');
      console.log(`Apify's response: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  console.log(`\nRun started: ${run.id} (status: ${run.status})`);
  if (run.pricingInfo?.minimalMaxTotalChargeUsd != null) {
    console.log(`Actor's own minimum allowed cap: $${run.pricingInfo.minimalMaxTotalChargeUsd}`);
  }

  const POLL_INTERVAL_MS = 5000;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000;
  let finished = run;
  while (!['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(finished.status)) {
    if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for run ${run.id} after ${POLL_TIMEOUT_MS / 1000}s (last status: ${finished.status})`);
    }
    await sleep(POLL_INTERVAL_MS);
    finished = await apiCall(`/actor-runs/${run.id}`, { token });
    console.log(`  ... status: ${finished.status} (${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`);
  }

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  const actualCostUsd = finished.usageTotalUsd ?? null;

  console.log(`\n=== RUN FINISHED: ${finished.status} (${elapsedSec}s) ===`);
  console.log(`Actual cost: ${actualCostUsd != null ? `$${actualCostUsd}` : '(not reported)'}`);
  if (finished.statusMessage) console.log(`Status message: ${finished.statusMessage}`);

  const blocked = HOMEDEPOT_BLOCK_RE.test(finished.statusMessage || '');
  console.log(`\nHOME DEPOT BLOCK DETECTED: ${blocked ? 'YES' : 'no'}`);

  if (finished.status !== 'SUCCEEDED') {
    console.log('\nRun did not succeed -- no dataset to inspect.');
    process.exitCode = 1;
    return;
  }

  const items = await apiCall(`/datasets/${finished.defaultDatasetId}/items`, { token });
  console.log(`\nItems returned: ${items.length}`);

  const withClearancePrice = items.filter((it) => it.clearance_price != null);
  console.log(`Items with a non-null clearance_price: ${withClearancePrice.length}`);

  console.log('\n=== CLEARANCE ITEM EXAMPLES (up to 10) ===');
  for (const it of withClearancePrice.slice(0, 10)) {
    console.log(
      `- "${(it.productTitle || '').slice(0, 70)}" | clearance $${it.clearance_price} | reg $${it.original_price ?? it.price} ` +
        `| ${it.clearance_percent_off ?? it.percent_off ?? '?'}% off | storeQty ${it.store_quantity ?? '?'}`
    );
  }
  if (withClearancePrice.length === 0 && items.length > 0) {
    console.log('(none had a non-null clearance_price -- showing first raw item for inspection:)');
    console.log(JSON.stringify(items[0], null, 2));
  }

  console.log('\n=== REFERENCE ITEM CHECKS ===');
  for (const check of CHECK_ITEMS) {
    const found = findItem(items, check);
    console.log(`\n${check.label} (storeSku ${check.storeSku} / itemId ${check.itemId}):`);
    console.log(`  Prior data: ${check.prior}`);
    if (found) {
      console.log(
        `  FOUND -- price $${found.price}, clearance_price ${found.clearance_price}, original_price ${found.original_price}, ` +
          `percent_off ${found.percent_off}, clearance_percent_off ${found.clearance_percent_off}, ` +
          `store_quantity ${found.store_quantity}, in_stock ${found.in_stock}`
      );
    } else {
      console.log('  NOT FOUND in this run\'s results.');
    }
  }

  // Cost extrapolation: use this run's own empirically observed $/item
  // (actual total charge, items returned) rather than assuming a specific
  // Apify plan tier -- this is what we'd actually pay at our current tier.
  if (actualCostUsd != null && items.length > 0) {
    const perItemUsd = actualCostUsd / items.length;
    const dailyStores = 8;
    const sundayStores = 24;
    // Nightly cadence: Mon-Sat (6 nights) x 8 stores, Sunday x 24 stores.
    // Using the clearance item counts this run actually found per store as
    // the per-store estimate (not a national average -- Greenfield only).
    const itemsPerStoreEstimate = withClearancePrice.length || items.length;
    const weeklyItemPulls = dailyStores * 6 * itemsPerStoreEstimate + sundayStores * itemsPerStoreEstimate;
    const weeklyRunStarts = dailyStores * 6 + sundayStores;
    const estWeeklyUsd = weeklyItemPulls * perItemUsd + weeklyRunStarts * 0.005;
    const estMonthlySimple = estWeeklyUsd * 4.345; // ~4.345 weeks/month
    console.log('\n=== MONTHLY COST ESTIMATE (nightly 8-store + Sunday 24-store Indiana) ===');
    console.log(`Observed rate this run: $${perItemUsd.toFixed(5)}/item extracted`);
    console.log(`Using this run's clearance-item count per store as the per-store estimate: ${itemsPerStoreEstimate} items/store`);
    console.log(`Weekly item-extraction cost: ~$${(weeklyItemPulls * perItemUsd).toFixed(2)} (${weeklyItemPulls} item-pulls/week)`);
    console.log(`Weekly run-start fees: ~$${(weeklyRunStarts * 0.005).toFixed(2)} (${weeklyRunStarts} runs/week @ $0.005)`);
    console.log(`Estimated monthly total: ~$${estMonthlySimple.toFixed(2)}`);
    console.log(
      'CAVEAT: based on Greenfield\'s own clearance-category size only (one store, one sample) -- ' +
        'other stores likely differ, and this does not include Big Ticket categories or Detail mode.'
    );
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Blocked: ${blocked ? 'YES' : 'no'}`);
  console.log(`Items returned: ${items.length}`);
  console.log(`Clearance-priced items: ${withClearancePrice.length}`);
  console.log(`Actual cost: ${actualCostUsd != null ? `$${actualCostUsd}` : '(not reported)'}`);
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  process.exitCode = 1;
});
