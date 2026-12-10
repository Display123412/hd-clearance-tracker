// data/cost-log.json: every real Apify cost this project has incurred,
// one entry per workflow run that reported a usageTotalUsd -- scan-
// clearance.mjs (job: daily-scan | sunday-scan | big-ticket-scan),
// watchlist-check.mjs, discover-skus.mjs, fallback-scan-store.mjs and
// sku-check.mjs all append to it. Used by the dashboard to show "spend
// this period vs the Apify Starter plan's $19/month" AND a projected
// monthly total per job (see index.html/app.js -- renderBudget /
// renderBudgetProjection). Logs every run, manual test_mode dispatches
// included -- those still charge the real Apify account, so they count
// against the real budget the same as a scheduled run does.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const COST_LOG_FILE = path.join(DATA_DIR, 'cost-log.json');

// Apify Starter plan renews on this day of the month (confirmed with the
// user: upgraded Dec 2026, first renewal Jan 6). The dashboard sums
// entries since the most recent occurrence of this day to show "spend
// this period".
export const BILLING_RENEWAL_DAY = 6;
export const MONTHLY_BUDGET_USD = 19;

export async function loadCostLog() {
  try {
    const payload = JSON.parse(await readFile(COST_LOG_FILE, 'utf8'));
    return Array.isArray(payload.entries) ? payload.entries : [];
  } catch {
    return [];
  }
}

// `job` is one of 'daily-scan' | 'sunday-scan' | 'watchlist-check' |
// 'discovery'. No-op if costUsd is null (Apify didn't report
// usageTotalUsd for this run -- nothing real to log).
export async function appendCost(job, costUsd, meta = {}) {
  if (costUsd == null) return;
  const entries = await loadCostLog();
  entries.push({ date: new Date().toISOString(), job, costUsd, ...meta });
  // ~2 years of entries at even a busy daily cadence -- plenty for any
  // period math, bounded growth.
  const trimmed = entries.slice(-2000);
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(COST_LOG_FILE, JSON.stringify({ entries: trimmed }, null, 2));
}
