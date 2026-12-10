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
//
// 2026-12-10 full-category pull: raised the cap to $1.00 and maxResults to
// 5000 so the actor's own internal pagination (there is no separate
// "page"/"maxPages" input -- maxResults is the only cap, confirmed from
// this actor's input schema) runs until it either exhausts Greenfield's
// sitewide In-Store Clearance category or hits the $1.00 charge cap,
// whichever comes first. Also added 60%+-off and Big Ticket (mowers,
// water heaters, flooring, tile) 30%+-off breakdowns.
const ACTOR = 'sian.agency~home-depot-product-scraper';
const API = 'https://api.apify.com/v2';
const MAX_TOTAL_CHARGE_USD = 1.0;
const MAX_RESULTS = 5000;
const STORE_ID = '2026';
const SITEWIDE_CLEARANCE_NAV_PARAM = '5yc1vZ7Zbwo6v'; // from N-5yc1vZ7Zbwo6v in categories.mjs

const BIG_TICKET_RE = /(mower|water heater|flooring|hardwood|laminate floor|vinyl plank|\btile\b)/i;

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

  console.log(`Starting FULL-CATEGORY PULL against ${ACTOR}`);
  console.log(`  store: ${STORE_ID} (Greenfield, IN)`);
  console.log(`  keywords: [] (only the navParams clearance search runs)`);
  console.log(`  navParams: ["${SITEWIDE_CLEARANCE_NAV_PARAM}"] (sitewide In-Store Clearance)`);
  console.log(`  maxResults: ${MAX_RESULTS}`);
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
        maxResults: MAX_RESULTS,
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
  const POLL_TIMEOUT_MS = 13 * 60 * 1000;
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
  console.log(
    `Exhausted vs capped: returned ${items.length} of maxResults=${MAX_RESULTS} -- ` +
      `${items.length < MAX_RESULTS ? 'category appears EXHAUSTED (ran out of listings before hitting maxResults)' : 'hit maxResults -- category may be LARGER than this pull captured'}`
  );

  const withClearancePrice = items.filter((it) => it.clearance_price != null);
  console.log(`Items with a non-null clearance_price: ${withClearancePrice.length}`);

  function pctOff(it) {
    const v = it.clearance_percent_off ?? it.percent_off;
    return v == null ? null : Number(v);
  }
  const items60plus = withClearancePrice.filter((it) => (pctOff(it) ?? 0) >= 60);
  console.log(`Clearance items at 60%+ off: ${items60plus.length}`);

  const bigTicketItems = items.filter(
    (it) => BIG_TICKET_RE.test(it.productTitle || '') || BIG_TICKET_RE.test(it.department || '')
  );
  const bigTicket30plus = bigTicketItems.filter((it) => it.clearance_price != null && (pctOff(it) ?? 0) >= 30);
  console.log(
    `Big Ticket (mower/water heater/flooring/tile) items in this pull: ${bigTicketItems.length}, ` +
      `of which 30%+ off: ${bigTicket30plus.length}`
  );
  if (bigTicket30plus.length > 0) {
    console.log('\n=== BIG TICKET 30%+ OFF EXAMPLES ===');
    for (const it of bigTicket30plus) {
      console.log(
        `- "${(it.productTitle || '').slice(0, 70)}" | clearance $${it.clearance_price} | reg $${it.original_price ?? it.price} ` +
          `| ${pctOff(it) ?? '?'}% off | storeQty ${it.store_quantity ?? '?'} | dept: ${it.department ?? '?'}`
      );
    }
  }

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

  console.log('\n=== SUMMARY ===');
  console.log(`Blocked: ${blocked ? 'YES' : 'no'}`);
  console.log(`Items returned: ${items.length}`);
  console.log(`Clearance-priced items: ${withClearancePrice.length}`);
  console.log(`Clearance items at 60%+ off: ${items60plus.length}`);
  console.log(`Big Ticket items seen: ${bigTicketItems.length}, 30%+ off: ${bigTicket30plus.length}`);
  console.log(`Actual cost (this one Greenfield full-category pull): ${actualCostUsd != null ? `$${actualCostUsd}` : '(not reported)'}`);
  console.log('REAL COST PER STORE = the "Actual cost" figure above, directly, for a full sitewide-clearance pull at one store.');
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  process.exitCode = 1;
});
