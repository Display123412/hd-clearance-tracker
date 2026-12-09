#!/usr/bin/env node
// Guard for the overnight per-store schedule (see .github/workflows/scan.yml):
// once any store's run hits the Home Depot block on a given night, every
// later store that night should skip its own scan entirely rather than
// walk into the same block (and spend the money doing so) -- each store
// fires as its own separate GitHub Actions run, so there's no in-memory
// state to share between them; this checks the one thing they do share,
// data/scan-status.json, committed by whichever store ran most recently
// tonight.
//
// "Tonight" = scan-status.json's `at` timestamp falls on today's UTC
// calendar date. The whole overnight window (midnight-8am Eastern) sits
// inside a single UTC date for the daily (05:00-13:00 UTC), Sunday
// sitewide (05:06-12:51 UTC), and Sunday big-ticket (11:06-12:51 UTC)
// schedules, so a same-UTC-date check is enough to distinguish "blocked
// earlier tonight" from "blocked some previous night" (which must NOT
// suppress tonight's first attempt).
//
// Checks ALL job names in scan-status.json, not just JOB_NAME: on Sunday
// night both sunday-scan (sitewide, all-Indiana) and big-ticket-scan
// (local 8) fire, and if either one gets blocked the other must stop too
// -- they're hitting the same Home Depot anti-bot protection, so letting
// the second job plow ahead just spends more money walking into the same
// block. JOB_NAME is only used to label this fire's own log line.
import { pullLatestData } from './git-sync.mjs';
import { loadJson } from './clearance-store.mjs';
import { SCAN_STATUS_FILE } from './scan-status.mjs';
import { appendFileSync } from 'node:fs';

const JOB_NAME = (process.env.JOB_NAME || '').trim() || '(unlabeled)';

function writeOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

async function main() {
  pullLatestData();
  const status = await loadJson(SCAN_STATUS_FILE, {});

  const todayUtc = new Date().toISOString().slice(0, 10);
  const blockedTonight = Object.entries(status).find(
    ([, jobStatus]) => jobStatus?.blocked === true && (jobStatus.at || '').slice(0, 10) === todayUtc
  );

  if (!blockedTonight) {
    console.log(`${JOB_NAME}: no block on record for tonight -- proceeding.`);
    writeOutput('skip', 'false');
    return;
  }

  const [blockedJob, blockedStatus] = blockedTonight;
  console.log(
    `${JOB_NAME}: ${blockedJob} already hit the Home Depot block earlier tonight (${blockedStatus.at}) -- ` +
      `skipping this store too, try again tomorrow night.`
  );
  writeOutput('skip', 'true');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
