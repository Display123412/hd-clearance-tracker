// Wrapper around the "s_actors/home-depot-scraper" Apify actor. Mode enum
// confirmed against the actor's own OpenAPI schema: "search" | "stock_check"
// | "stores" (the UI calls the last one "Find stores", the API value is
// "stores").
//
// Uses the async run -> poll -> fetch-dataset pattern rather than
// run-sync-get-dataset-items: that sync endpoint has a hard 300-second
// server-side cap, and this actor (it scrapes the live site) routinely takes
// 60-230+ seconds for even a single-store lookup, so a multi-store search
// blows past it (confirmed in testing: a 5-store/1-category scan hit
// "run-timeout-exceeded" at the 300s mark).
const ACTOR = 's_actors~home-depot-scraper';
const API = 'https://api.apify.com/v2';

const POLL_INTERVAL_MS = 5000;
const DEFAULT_POLL_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes, used only if no explicit timeoutSecs is given
const POLL_BUFFER_MS = 2 * 60 * 1000; // give Apify's own explicit timeout a chance to end the run cleanly first

// Home Depot's own anti-bot defense, not a transient Apify-side hiccup --
// confirmed (Dec 2026) via two different run statusMessage wordings so
// far: "All 1 request(s) failed: Home Depot is refusing requests right
// now, or the item IDs or category links are not valid. Try again in a
// few minutes." and, from the benchmark stock_check test on 2026-12-09,
// "Home Depot is not answering right now (store lookup failed). Try
// again in a few minutes." -- the actor's own wording for this clearly
// varies by call mode/failure path, so this matches on the stable
// "Home Depot is ... right now" core rather than one exact phrase.
// Retrying immediately just spends more money hitting the same block, so
// callers get a tagged error (err.isHomeDepotBlock) they can stop on
// instead of retrying.
const HOMEDEPOT_BLOCK_RE = /Home Depot is (?:refusing requests|not answering) right now/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiCall(path, { token, method = 'GET', body } = {}) {
  const url = `${API}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apify API ${method} ${path} failed: ${res.status} ${res.statusText} — ${text.slice(0, 500)}`);
  }
  return res.json();
}

async function runOnce(input, token, timeoutSecs) {
  // timeoutSecs is a run-level setting (query param on the start-run call),
  // not part of the actor's own JSON input.
  const startPath = `/acts/${ACTOR}/runs${timeoutSecs ? `?timeout=${encodeURIComponent(timeoutSecs)}` : ''}`;
  const started = await apiCall(startPath, { token, method: 'POST', body: input });
  const runId = started.data.id;

  // Poll a bit longer than the explicit actor-side timeout, so Apify's own
  // timeout is what ends a stuck run (cleanly, as TIMED-OUT) rather than us
  // giving up on it first.
  const pollTimeoutMs = timeoutSecs ? timeoutSecs * 1000 + POLL_BUFFER_MS : DEFAULT_POLL_TIMEOUT_MS;
  const deadline = Date.now() + pollTimeoutMs;
  let run = started.data;
  while (!['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(run.status)) {
    if (Date.now() > deadline) {
      // Don't just walk away: the run keeps going (and billing) on Apify's
      // side. Abort it server-side before throwing, so a retry doesn't end
      // up racing a duplicate run against the same store/monitor (this
      // happened in testing and likely triggered rate-limiting on top of
      // wasting cost on both runs).
      try {
        await apiCall(`/actor-runs/${runId}/abort`, { token, method: 'POST' });
      } catch {
        // best-effort -- still throw the timeout error either way
      }
      throw new Error(`Apify run ${runId} did not finish within ${pollTimeoutMs / 1000}s (last status: ${run.status}) -- aborted it`);
    }
    await sleep(POLL_INTERVAL_MS);
    const polled = await apiCall(`/actor-runs/${runId}`, { token });
    run = polled.data;
  }

  if (run.status !== 'SUCCEEDED') {
    const err = new Error(
      `Apify run ${runId} ended with status ${run.status}${run.statusMessage ? `: ${run.statusMessage}` : ''}`
    );
    if (HOMEDEPOT_BLOCK_RE.test(run.statusMessage || '')) err.isHomeDepotBlock = true;
    throw err;
  }

  const items = await apiCall(`/datasets/${run.defaultDatasetId}/items?clean=true`, { token });
  // usageTotalUsd is Apify's own "what you actually pay" figure for this
  // run (per their API docs) -- report that instead of our own estimate.
  return {
    items,
    runId,
    usageTotalUsd: run.usageTotalUsd ?? null,
    chargedEventCounts: run.chargedEventCounts ?? null,
  };
}

// The underlying actor occasionally fails or times out a single run
// transiently (seen in testing). Retry a few times with backoff.
// `input.timeoutSecs`, if present, is pulled out and sent as the run-level
// timeout (not part of the actor's own JSON input).
export async function runActor({ timeoutSecs, ...input }, { token = process.env.APIFY_TOKEN, retries = 3 } = {}) {
  if (!token) {
    throw new Error(
      'Missing Apify token. Set APIFY_TOKEN as an environment variable (locally) ' +
      'or as a GitHub Actions secret named APIFY_TOKEN (in the workflow).'
    );
  }

  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await runOnce(input, token, timeoutSecs);
    } catch (err) {
      lastErr = err;
      if (err.isHomeDepotBlock) break; // retrying just hits the same block again -- stop now, don't burn more cost
      if (attempt < retries) {
        const waitMs = 5000 * attempt;
        console.warn(`  Attempt ${attempt}/${retries} failed, retrying in ${waitMs / 1000}s: ${err.message.slice(0, 200)}`);
        await sleep(waitMs);
      }
    }
  }
  throw lastErr;
}
