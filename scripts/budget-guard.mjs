#!/usr/bin/env node
// Hard monthly budget guard. Added 2026-12-15 per owner's explicit
// request after real Apify spend hit $41.50 in 8 days against a
// $25/month cap, and reading data/cost-log.json alone wouldn't have
// caught it: that file only records what each script's own appendCost()
// call manages to log before exiting, and real month-to-date usage
// (confirmed via the account's own billing API, see apify-usage.mjs)
// ran ~$22.86 ahead of it. This guard reads the SAME live API instead,
// so it can't be fooled by a gap in local logging.
//
// Every non-essential scheduled job (full-scan-24, sku-check,
// water-heater-watch -- NOT daily-scan's cheap watchlist-only check,
// which stays essential/always-on so a tracked item's price drop is
// never missed) runs this FIRST and reads its `skip` output: 'true'
// means skip the real work this run. Fails OPEN (skip=false) if the
// usage API itself can't be reached, so a transient Apify API hiccup
// never silently cancels every scan for the rest of the month.
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { getMonthToDateUsageUsd } from './apify-usage.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'budget-guard-state.json');
const THRESHOLD_USD = Number(process.env.BUDGET_GUARD_THRESHOLD_USD || 20);
const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const JOB_NAME = process.env.JOB_NAME || 'unknown';

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveState(state) {
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

async function sendDiscordAlert(usageUsd) {
  if (!DISCORD_WEBHOOK_URL) {
    console.log('  [no DISCORD_WEBHOOK_URL set] would alert: budget guard tripped');
    return;
  }
  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: 'Apify Budget Guard Tripped',
            description:
              `Month-to-date Apify usage is $${usageUsd.toFixed(2)}, over the $${THRESHOLD_USD.toFixed(2)} threshold. ` +
              `Non-essential scans (full-scan-24, sku-check, water-heater-watch) are being skipped for the rest of this ` +
              `billing cycle; the daily watchlist-only check keeps running.`,
            color: 0xe74c3c,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });
    if (!res.ok) console.error(`  Discord webhook failed: HTTP ${res.status}`);
  } catch (err) {
    console.error(`  Discord webhook error: ${err.message}`);
  }
}

async function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) await appendFile(file, `${name}=${value}\n`);
}

let usageUsd;
try {
  ({ usageUsd } = await getMonthToDateUsageUsd());
} catch (err) {
  console.error(`Could not read Apify usage (${err.message}) -- failing OPEN (skip=false) so a transient API error never silently cancels every scan.`);
  await setOutput('skip', 'false');
  process.exit(0);
}

if (usageUsd == null) {
  console.error('Apify usage API did not return a usable field -- failing OPEN (skip=false).');
  await setOutput('skip', 'false');
  process.exit(0);
}

console.log(`[${JOB_NAME}] Apify month-to-date usage: $${usageUsd.toFixed(4)} (threshold $${THRESHOLD_USD.toFixed(2)})`);
const overThreshold = usageUsd >= THRESHOLD_USD;
await setOutput('skip', String(overThreshold));

if (overThreshold) {
  console.warn(`OVER THRESHOLD -- ${JOB_NAME} should skip its real work this run.`);
  const state = await loadState();
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastAlertDate !== today) {
    await sendDiscordAlert(usageUsd);
    state.lastAlertDate = today;
    await saveState(state);
  } else {
    console.log('Already sent a budget-guard Discord alert today -- not duplicating it.');
  }
} else {
  console.log('Under threshold -- proceeding normally.');
}
