// Thin wrapper around the "s_actors/home-depot-scraper" Apify actor's
// run-sync-get-dataset-items endpoint. Confirmed against the actor's own
// OpenAPI schema: mode enum is exactly "search" | "stock_check" | "stores"
// (the UI calls the last one "Find stores", but the API value is "stores").
const ACTOR_PATH = 'acts/s_actors~home-depot-scraper/run-sync-get-dataset-items';
const BASE_URL = `https://api.apify.com/v2/${ACTOR_PATH}`;

export async function runActor(input, { token = process.env.APIFY_TOKEN } = {}) {
  if (!token) {
    throw new Error(
      'Missing Apify token. Set APIFY_TOKEN as an environment variable (locally) ' +
      'or as a GitHub Actions secret named APIFY_TOKEN (in the workflow).'
    );
  }

  const url = `${BASE_URL}?token=${encodeURIComponent(token)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Apify actor call failed: ${res.status} ${res.statusText} — ${body.slice(0, 500)}`);
  }

  return res.json();
}
