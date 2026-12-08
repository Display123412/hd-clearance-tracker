// Shared data/scan-status.json helper -- lets a run flag "this job got
// blocked by Home Depot, not just found nothing" so the dashboard can show
// that instead of a silent zero, and the next run's prune logic can tell
// the difference. Keyed by job name so one job's status never clobbers
// another's (daily-scan, sunday-scan, watchlist-check, discovery).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const SCAN_STATUS_FILE = path.join(DATA_DIR, 'scan-status.json');

export async function setScanStatus(job, { blocked, message = null } = {}) {
  let payload = {};
  try {
    payload = JSON.parse(await readFile(SCAN_STATUS_FILE, 'utf8'));
  } catch {
    // missing/corrupt -- start fresh
  }
  payload[job] = { blocked: blocked === true, message, at: new Date().toISOString() };
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SCAN_STATUS_FILE, JSON.stringify(payload, null, 2));
}
