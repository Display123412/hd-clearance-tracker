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
// "Tonight" = scan-status.json's `at` timestamp for this job falls on
// today's UTC calendar date. The whole overnight window (midnight-8am
// Eastern) sits inside a single UTC date for both the daily (05:00-13:00
// UTC) and Sunday (05:06-12:46 UTC) schedules, so a same-UTC-date check
// is enough to distinguish "blocked earlier tonight" from "blocked some
// previous night" (which must NOT suppress tonight's first attempt).
import { pullLatestData } from './git-sync.mjs';
import { loadJson } from './clearance-store.mjs';
import { SCAN_STATUS_FILE } from './scan-status.mjs';
import { appendFileSync } from 'node:fs';

const JOB_NAME = (process.env.JOB_NAME || '').trim();

function writeOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

async function main() {
  if (!JOB_NAME) throw new Error('Set JOB_NAME (daily-scan or sunday-scan).');

  pullLatestData();
  const status = await loadJson(SCAN_STATUS_FILE, {});
  const jobStatus = status[JOB_NAME];

  if (!jobStatus || jobStatus.blocked !== true) {
    console.log(`${JOB_NAME}: no block on record -- proceeding.`);
    writeOutput('skip', 'false');
    return;
  }

  const todayUtc = new Date().toISOString().slice(0, 10);
  const blockedUtcDate = (jobStatus.at || '').slice(0, 10);
  if (blockedUtcDate === todayUtc) {
    console.log(
      `${JOB_NAME}: already hit the Home Depot block earlier tonight (${jobStatus.at}) -- skipping this store, try again tomorrow night.`
    );
    writeOutput('skip', 'true');
  } else {
    console.log(`${JOB_NAME}: last block on record was ${jobStatus.at || 'unknown'}, a previous night -- proceeding.`);
    writeOutput('skip', 'false');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
