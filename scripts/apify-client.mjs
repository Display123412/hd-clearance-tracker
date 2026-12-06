// Thin wrapper around the "s_actors/home-depot-scraper" Apify actor's
// run-sync-get-dataset-items endpoint. Confirmed against the actor's own
// OpenAPI schema: mode enum is exactly "search" | "stock_check" | "stores"
// (the UI calls the last one "Find stores", but the API value is "stores").
const ACTOR_PATH = 'acts/s_actors~home-depot-scraper/run-sync-get-dataset-items';
const BASE_URL = `https://api.apify.com/v2/${ACTOR_PATH}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The underlying actor scrapes a live site and occasionally fails a single
// run transiently (seen in testing: 3 of 4 identical calls succeeded, 1
// failed with "run-failed"). Retry a few times with backoff before giving up.
export async function runActor(input, { token = process.env.APIFY_TOKEN, retries = 3 } = {}) {
  if (!token) {
    throw new Error(
      'Missing Apify token. Set APIFY_TOKEN as an environment variable (locally) ' +
      'or as a GitHub Actions secret named APIFY_TOKEN (in the workflow).'
    );
  }

  const url = `${BASE_URL}?token=${encodeURIComponent(token)}`;
  let lastErr;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });

    if (res.ok) return res.json();

    const body = await res.text().catch(() => '');
    lastErr = new Error(`Apify actor call failed: ${res.status} ${res.statusText} — ${body.slice(0, 500)}`);

    if (attempt < retries) {
      const waitMs = 5000 * attempt;
      console.warn(`  Attempt ${attempt}/${retries} failed, retrying in ${waitMs / 1000}s: ${lastErr.message.slice(0, 200)}`);
      await sleep(waitMs);
    }
  }

  throw lastErr;
}
