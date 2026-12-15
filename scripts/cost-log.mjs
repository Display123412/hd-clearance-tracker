// data/cost-log.json: every real Apify cost this project has incurred,
// one entry per workflow run that reported a usageTotalUsd -- scan-
// clearance.mjs (job: daily-scan | sunday-scan | big-ticket-scan),
// watchlist-check.mjs, discover-skus.mjs, fallback-scan-store.mjs and
// sku-check.mjs all append to it. This file is NOT published to the
// public dashboard (see _config.yml's Jekyll exclude) -- spend and the
// monthly projection are owner-only info, written instead to this run's
// GitHub Actions job summary by writeCostSummary() below, called from
// appendCost() every time a cost is actually logged.
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const COST_LOG_FILE = path.join(DATA_DIR, 'cost-log.json');

// Apify plan renews on this day of the month (confirmed with the user:
// upgraded Dec 2026, first renewal Jan 6). The job summary sums entries
// since the most recent occurrence of this day to show "spend this
// period".
export const BILLING_RENEWAL_DAY = 6;
// Raised 2026-12-10 per owner: limit raised to $50 for the period that
// resets Jan 6 (was $19, the Apify Starter plan default). Spending itself
// stays conservative (sku-check $0.25/night, no other manual runs) --
// this is just the guard/projection ceiling, not a target.
export const MONTHLY_BUDGET_USD = 50;

// Mirrors the dashboard's former JOB_LABELS (removed from assets/app.js
// along with the public budget card -- see index.html).
const JOB_LABELS = {
  'daily-scan': 'Daily local',
  'sunday-scan': 'Sunday all-Indiana',
  'big-ticket-scan': 'Big Ticket (weekly)',
  'watchlist-check': 'Watchlist check',
  discovery: 'Discovery',
  'fallback-scan': 'sian.agency fallback',
  'sku-check': 'Per-item sku-check',
  'water-heater-watch': 'Water heater watch',
};
const SKU_CHECK_COST_CAP_USD = 0.25; // mirrors scripts/sku-check.mjs's default
const DAYS_PER_MONTH = 30.44; // 365.25 / 12
const JOB_PROJECTION_FALLBACK = {
  'sku-check': SKU_CHECK_COST_CAP_USD * DAYS_PER_MONTH, // nightly, 7x/week
};
const PROJECTION_TRAILING_DAYS = 30;

function fmtMoney(n) {
  return `$${n.toFixed(2)}`;
}

// The most recent occurrence of BILLING_RENEWAL_DAY -- today's date if
// today IS that day, otherwise the closest one before it.
function currentPeriodStart(now) {
  const day = now.getDate();
  return day >= BILLING_RENEWAL_DAY
    ? new Date(now.getFullYear(), now.getMonth(), BILLING_RENEWAL_DAY)
    : new Date(now.getFullYear(), now.getMonth() - 1, BILLING_RENEWAL_DAY);
}

// Projects each job's monthly cost from its own real trailing-30-day
// spend (scaled to a 30.44-day month), falling back to
// JOB_PROJECTION_FALLBACK only for a job with zero entries in that
// window. Returns a Map<job, {usd, estimated}>.
function projectedMonthlyByJob(entries) {
  const cutoff = Date.now() - PROJECTION_TRAILING_DAYS * 24 * 60 * 60 * 1000;
  const recent = entries.filter((e) => new Date(e.date).getTime() >= cutoff);
  const sums = new Map();
  for (const e of recent) sums.set(e.job, (sums.get(e.job) || 0) + (e.costUsd || 0));

  const projected = new Map();
  for (const [job, sum] of sums) {
    projected.set(job, { usd: (sum / PROJECTION_TRAILING_DAYS) * DAYS_PER_MONTH, estimated: false });
  }
  for (const [job, estimateUsd] of Object.entries(JOB_PROJECTION_FALLBACK)) {
    if (!projected.has(job)) projected.set(job, { usd: estimateUsd, estimated: true });
  }
  return projected;
}

// Writes spend-this-period + projected-monthly to this run's GitHub
// Actions job summary (the Actions tab) -- owner-only, since the summary
// isn't published anywhere public. No-op outside GitHub Actions
// (GITHUB_STEP_SUMMARY unset) and when there's no cost history yet.
export async function writeCostSummary() {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  const entries = await loadCostLog();
  if (!entries.length) return;

  const periodStart = currentPeriodStart(new Date());
  const inPeriod = entries.filter((e) => new Date(e.date) >= periodStart);
  const spend = inPeriod.reduce((sum, e) => sum + (e.costUsd || 0), 0);
  const byJob = new Map();
  for (const e of inPeriod) byJob.set(e.job, (byJob.get(e.job) || 0) + (e.costUsd || 0));

  const projected = projectedMonthlyByJob(entries);
  const projectedTotal = [...projected.values()].reduce((sum, p) => sum + p.usd, 0);
  const periodLabel = periodStart.toISOString().slice(0, 10);

  const jobs = new Set([...byJob.keys(), ...projected.keys()]);
  const rows = [...jobs]
    .sort((a, b) => (byJob.get(b) || 0) - (byJob.get(a) || 0))
    .map((job) => {
      const periodUsd = byJob.get(job) || 0;
      const p = projected.get(job);
      const projStr = p ? `${fmtMoney(p.usd)}${p.estimated ? ' (est.)' : ''}` : '—';
      return `| ${JOB_LABELS[job] || job} | ${fmtMoney(periodUsd)} | ${projStr} |`;
    });

  const lines = [
    '## Apify spend (owner-only)',
    '',
    `**This period (since ${periodLabel}):** ${fmtMoney(spend)} of ${fmtMoney(MONTHLY_BUDGET_USD)}${spend > MONTHLY_BUDGET_USD ? ' ⚠️ OVER' : ''}`,
    '',
    '| Job | This period | Projected monthly |',
    '|---|---|---|',
    ...rows,
    '',
    `**Projected this month (all jobs):** ${fmtMoney(projectedTotal)} of ${fmtMoney(MONTHLY_BUDGET_USD)}${projectedTotal > MONTHLY_BUDGET_USD ? ' ⚠️ OVER' : ''}`,
    `_Based on the last ${PROJECTION_TRAILING_DAYS} days, scaled to a month._`,
    '',
  ];
  await appendFile(summaryFile, lines.join('\n') + '\n');
}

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
  await writeCostSummary();
}
