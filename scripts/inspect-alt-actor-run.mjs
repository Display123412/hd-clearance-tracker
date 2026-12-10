// Read-only follow-up to test-alt-actor.mjs: re-fetches an already-finished
// run's dataset (free -- no new actor invocation, no new charge) to check
// whether the actor's default keywords:["cordless drill"] ran alongside
// our navParams and diluted the results/budget with non-clearance items.
const API = 'https://api.apify.com/v2';
const RUN_ID = process.env.RUN_ID;

async function apiCall(path, { token } = {}) {
  const res = await fetch(`${API}${path}?token=${encodeURIComponent(token)}`);
  const json = await res.json();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json).slice(0, 500)}`);
  return json.data ?? json;
}

async function main() {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN env var is required');
  if (!RUN_ID) throw new Error('RUN_ID env var is required');

  const run = await apiCall(`/actor-runs/${RUN_ID}`, { token });
  console.log(`Run ${RUN_ID}: status=${run.status}, datasetId=${run.defaultDatasetId}`);

  const items = await apiCall(`/datasets/${run.defaultDatasetId}/items`, { token });
  console.log(`Total items: ${items.length}`);

  let viaClearanceNav = 0;
  let viaDrillKeyword = 0;
  let hasClearancePrice = 0;
  let hasNonClearancePromo = 0;
  const titles = [];

  for (const it of items) {
    const searches = it.metadata?.searches || [];
    const onlyNav = searches.length === 1 && searches[0]?.startsWith('nav:');
    const onlyDrill = searches.length === 1 && searches[0] === 'cordless drill';
    if (onlyNav) viaClearanceNav++;
    if (onlyDrill) viaDrillKeyword++;
    if (it.clearance_price != null) hasClearancePrice++;
    if (it.clearance_price == null && it.on_promotion) hasNonClearancePromo++;
    titles.push(
      `[searches=${JSON.stringify(searches)}] clearance_price=${it.clearance_price} on_promotion=${it.on_promotion} -- ${it.productTitle?.slice(0, 70)}`
    );
  }

  console.log(`\nItems whose ONLY search tag is the nav param (clearance category): ${viaClearanceNav}`);
  console.log(`Items whose ONLY search tag is "cordless drill" (default keyword): ${viaDrillKeyword}`);
  console.log(`Items with a non-null clearance_price: ${hasClearancePrice}`);
  console.log(`Items with on_promotion=true but clearance_price=null (Special Buy, not clearance): ${hasNonClearancePromo}`);

  console.log('\nAll items (search tags + clearance status + title):');
  for (const line of titles) console.log(`  ${line}`);
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exitCode = 1;
});
