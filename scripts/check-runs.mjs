#!/usr/bin/env node
// Diagnostic: look up specific Apify run IDs directly (status, usageTotalUsd,
// chargedEventCounts), and abort any that are still RUNNING/READY. Used to
// audit cost/state after a scan step gives up on a run client-side (poll
// timeout) without stopping it server-side.
const API = 'https://api.apify.com/v2';
const token = process.env.APIFY_TOKEN;
const runIds = (process.env.RUN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const doAbort = String(process.env.ABORT || '').toLowerCase() === 'true';

async function apiCall(path, { method = 'GET' } = {}) {
  const url = `${API}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  const res = await fetch(url, { method });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

async function main() {
  if (!token) throw new Error('Missing APIFY_TOKEN');
  if (!runIds.length) throw new Error('No RUN_IDS given');

  for (const runId of runIds) {
    const { data: run } = await apiCall(`/actor-runs/${runId}`);
    console.log(
      `RUN ${runId}: status=${run.status} usageTotalUsd=${run.usageTotalUsd} ` +
        `startedAt=${run.startedAt} finishedAt=${run.finishedAt} ` +
        `chargedEventCounts=${JSON.stringify(run.chargedEventCounts)}`
    );
    if (doAbort && ['RUNNING', 'READY'].includes(run.status)) {
      const aborted = await apiCall(`/actor-runs/${runId}/abort`, { method: 'POST' });
      console.log(`  -> ABORTED. New status=${aborted.data.status} usageTotalUsd=${aborted.data.usageTotalUsd}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
