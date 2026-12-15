// Reads the Apify account's actual month-to-date usage from Apify's own
// billing API -- the ground truth for "how much have we really spent this
// month", independent of this repo's own data/cost-log.json (which only
// records what each script's own appendCost() call managed to log before
// exiting; a run killed by a GitHub Actions timeout before reaching its
// final appendCost() call spends real money that cost-log.json never
// sees -- confirmed 2026-12-15 against a real billing-vs-log gap).
//
// Used two ways: (1) scripts/check-apify-usage.mjs, a one-off diagnostic
// to reconcile against cost-log.json; (2) the per-run budget guard (see
// scripts/budget-guard.mjs) that every scheduled workflow now calls
// before doing any real work.
const API = 'https://api.apify.com/v2';

// Returns { usageUsd, cycleStart, cycleEnd } for the CURRENT monthly
// usage cycle, straight from Apify's own account-limits endpoint.
export async function getMonthToDateUsageUsd(token = process.env.APIFY_TOKEN) {
  const res = await fetch(`${API}/users/me/limits?token=${encodeURIComponent(token)}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apify usage API failed: ${res.status} ${res.statusText} — ${text.slice(0, 300)}`);
  }
  const json = await res.json();
  const current = json?.data?.current || {};
  // Apify's documented field is monthlyUsageUsd on /users/me/limits'
  // "current" block; fall back to scanning for any *UsageUsd-shaped key
  // in case the field name differs by account/API version, rather than
  // silently reporting 0 and letting a budget guard wrongly wave spend
  // through.
  let usageUsd = current.monthlyUsageUsd;
  if (typeof usageUsd !== 'number') {
    const fallbackKey = Object.keys(current).find((k) => /usageUsd$/i.test(k));
    usageUsd = fallbackKey ? current[fallbackKey] : null;
  }
  return {
    usageUsd: typeof usageUsd === 'number' ? usageUsd : null,
    raw: current,
  };
}
