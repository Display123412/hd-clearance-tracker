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
const ACTOR = 'sian.agency~home-depot-product-scraper';
const API = 'https://api.apify.com/v2';
const MAX_TOTAL_CHARGE_USD = 0.25;
const STORE_ID = '2026';
const SITEWIDE_CLEARANCE_NAV_PARAM = '5yc1vZ7Zbwo6v'; // from N-5yc1vZ7Zbwo6v in categories.mjs
const RYOBI_BRUSH_ITEM_ID = '323015158';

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

async function main() {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN env var is required');

  console.log(`Starting test run against ${ACTOR}`);
  console.log(`  store: ${STORE_ID} (Greenfield, IN)`);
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
        navParams: [SITEWIDE_CLEARANCE_NAV_PARAM],
        scrapeMode: 'overview',
        storeId: STORE_ID,
        maxResults: 50,
      },
    });
  } catch (err) {
    if (err.httpStatus === 400) {
      console.log('\nRESULT: Run was REFUSED before it started (HTTP 400) -- nothing was spent.');
      console.log(`Apify's response: ${err.message}`);
      console.log(
        "\nLikely cause: this actor's own minimum allowed maxTotalChargeUsd is above our " +
          `$${MAX_TOTAL_CHARGE_USD.toFixed(2)} cap. Re-run with a higher cap (after checking with the ` +
          'owner) if that minimum is reported above and still acceptable.'
      );
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  console.log(`\nRun started: ${run.id} (status: ${run.status})`);
  if (run.pricingInfo?.minimalMaxTotalChargeUsd != null) {
    console.log(`Actor's own minimum allowed cap: $${run.pricingInfo.minimalMaxTotalChargeUsd}`);
  }

  // Poll (async run -> poll -> fetch-dataset pattern, same reasoning as
  // scripts/apify-client.mjs: this kind of live-site scrape routinely
  // takes well over the API's own 60s synchronous-wait ceiling).
  const POLL_INTERVAL_MS = 5000;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000; // 10 min ceiling for one store, one category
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

  if (items.length > 0) {
    console.log('\nSample item (first result), all fields:');
    console.log(JSON.stringify(items[0], null, 2));

    const fieldsPresent = Object.keys(items[0]);
    console.log(`\nFields present on sample item: ${fieldsPresent.join(', ')}`);
  }

  const ryobi = items.find(
    (it) =>
      String(it.itemId ?? it.productId ?? it.id ?? '').includes(RYOBI_BRUSH_ITEM_ID) ||
      String(it.sku ?? it.storeSku ?? '').includes(RYOBI_BRUSH_ITEM_ID) ||
      String(it.url ?? '').includes(RYOBI_BRUSH_ITEM_ID)
  );
  console.log(`\nRyobi brush (itemId ${RYOBI_BRUSH_ITEM_ID}) found in this run's results: ${ryobi ? 'YES' : 'no'}`);
  if (ryobi) {
    console.log('Ryobi brush item, full record:');
    console.log(JSON.stringify(ryobi, null, 2));
  } else {
    console.log(
      '(Not surfaced in this capped, top-sellers-sorted clearance pull -- expected, since the budget ' +
        'only covers a small slice of the category. Our own last known-good data for this item at ' +
        'Greenfield, from before the block (2026-12-07 11:22 UTC): price $4.99, regularPrice $49.97, ' +
        '90% off, onlineQuantity 9.)'
    );
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Blocked: ${blocked ? 'YES' : 'no'}`);
  console.log(`Items returned: ${items.length}`);
  console.log(`Actual cost: ${actualCostUsd != null ? `$${actualCostUsd}` : '(not reported)'}`);
  console.log(`Ryobi brush present in results: ${ryobi ? 'yes' : 'no'}`);
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  process.exitCode = 1;
});
