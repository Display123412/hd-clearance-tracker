// Tracks, per (storeId, department), whether the last two full scans
// (ALWAYS_SPLIT_DEPARTMENTS runs only -- see scan-clearance.mjs) found
// anything there. Added 2026-12-15 per owner's request, part of the
// Apify budget cut: a department that's genuinely empty at a given
// store twice in a row is unlikely to suddenly have clearance rows the
// following week, so skip that one call next time -- but re-check it
// at least once a month regardless, in case something new shows up.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const FILE = path.join(import.meta.dirname, '..', 'data', 'empty-run-tracker.json');
const RECHECK_DAYS = 30;

function key(storeId, department) {
  return `${storeId}__${department}`;
}

export async function loadTracker() {
  try {
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return {};
  }
}

export async function saveTracker(tracker) {
  await writeFile(FILE, JSON.stringify(tracker, null, 2));
}

// True when this (storeId, department) pair's last 2 checks were both
// empty AND it's been checked more recently than RECHECK_DAYS ago --
// i.e. skip it this run.
export function shouldSkip(tracker, storeId, department) {
  const entry = tracker[key(storeId, department)];
  if (!entry || entry.emptyStreak < 2 || !entry.lastChecked) return false;
  const daysSince = (Date.now() - new Date(entry.lastChecked).getTime()) / 86400000;
  return daysSince < RECHECK_DAYS;
}

// Updates the streak for one (storeId, department) pair after a real
// (non-skipped) check. rowCount is how many rows THIS STORE got from
// THIS department this run (not the whole batch's total).
export function recordResult(tracker, storeId, department, rowCount) {
  const k = key(storeId, department);
  const entry = tracker[k] || { emptyStreak: 0, lastChecked: null };
  entry.lastChecked = new Date().toISOString();
  entry.emptyStreak = rowCount === 0 ? entry.emptyStreak + 1 : 0;
  tracker[k] = entry;
}
