// Decides whether this week's sian.agency fallback scan (see
// .github/workflows/scan.yml's fallback-scan job and
// scripts/fallback-scan-store.mjs) should run at all.
//
// Reads ONLY the git HISTORY of data/scan-status.json -- the shared file
// the s_actors nightly/Sunday jobs already write to via
// scripts/scan-status.mjs -- and never writes to that file itself, so
// this can never accidentally trip check-blocked-tonight.mjs's "someone
// already hit the block tonight" gate for the real s_actors jobs (that
// gate looks at ALL keys in scan-status.json, not just its own job's).
//
// "Needed" = every job entry recorded for each of the last 3 distinct
// UTC calendar dates before today was blocked:true -- i.e. s_actors has
// not had a single successful night in 3+ days. One success anywhere in
// that window skips the fallback for this week.
import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pullLatestData } from './git-sync.mjs';

const SCAN_STATUS_PATH = 'data/scan-status.json';
const LOOKBACK_DAYS_GIT = 10; // generous window to find 3 resolved prior days
const REQUIRED_BLOCKED_DAYS = 3;

function writeOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

function git(cmd) {
  return execSync(cmd, { encoding: 'utf8' }).trim();
}

// date (YYYY-MM-DD, UTC) -> { [jobName]: blocked boolean }, built from
// each commit's snapshot of scan-status.json, keyed by each entry's own
// `at` timestamp (not the commit date) -- this matches exactly what
// check-blocked-tonight.mjs itself considers "that night's" status.
function buildDailyBlockMap() {
  let hashes = [];
  try {
    hashes = git(`git log --since="${LOOKBACK_DAYS_GIT} days ago" --format=%H -- ${SCAN_STATUS_PATH}`)
      .split('\n')
      .filter(Boolean);
  } catch {
    return new Map();
  }

  const byDate = new Map();
  const seenJobDate = new Set();
  // Newest first (git log's default order) -- the first time we see a
  // given (job, date) pair is its final value for that date, since a
  // day's last write is whichever store ended that night's loop
  // (block, exhaustion, or time budget).
  for (const hash of hashes) {
    let content;
    try {
      content = git(`git show ${hash}:${SCAN_STATUS_PATH}`);
    } catch {
      continue;
    }
    let json;
    try {
      json = JSON.parse(content);
    } catch {
      continue;
    }
    for (const [job, status] of Object.entries(json)) {
      const date = (status?.at || '').slice(0, 10);
      if (!date) continue;
      const key = `${job}|${date}`;
      if (seenJobDate.has(key)) continue;
      seenJobDate.add(key);
      if (!byDate.has(date)) byDate.set(date, {});
      byDate.get(date)[job] = status.blocked === true;
    }
  }
  return byDate;
}

async function main() {
  pullLatestData();

  const byDate = buildDailyBlockMap();
  const todayUtc = new Date().toISOString().slice(0, 10);

  const priorDates = [...byDate.keys()].filter((d) => d < todayUtc).sort().reverse();

  if (priorDates.length < REQUIRED_BLOCKED_DAYS) {
    console.log(
      `Only ${priorDates.length} prior day(s) on record -- not enough history to confirm ` +
        `${REQUIRED_BLOCKED_DAYS}+ blocked days. Skipping the fallback this week.`
    );
    writeOutput('needed', 'false');
    return;
  }

  const last3 = priorDates.slice(0, REQUIRED_BLOCKED_DAYS);
  let allBlocked = true;
  for (const date of last3) {
    const jobs = byDate.get(date) || {};
    const jobNames = Object.keys(jobs);
    const dayBlocked = jobNames.length > 0 && jobNames.every((j) => jobs[j] === true);
    console.log(
      `${date}: ${jobNames.map((j) => `${j}=${jobs[j] ? 'blocked' : 'ok'}`).join(', ') || '(no job ran)'} -- ` +
        `${dayBlocked ? 'BLOCKED' : 'not fully blocked'}`
    );
    if (!dayBlocked) allBlocked = false;
  }

  if (allBlocked) {
    console.log(`\ns_actors has been blocked on all of the last ${REQUIRED_BLOCKED_DAYS} days (${last3.join(', ')}) -- running the fallback.`);
    writeOutput('needed', 'true');
  } else {
    console.log(`\ns_actors succeeded on at least one of the last ${REQUIRED_BLOCKED_DAYS} days -- skipping the fallback this week.`);
    writeOutput('needed', 'false');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
