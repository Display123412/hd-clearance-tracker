#!/usr/bin/env node
// One-off diagnostic: lists every Apify actor run on this account in a
// date range, straight from Apify's own API (ground truth), with actor
// id, status, and real cost -- used to find exactly which spend
// data/cost-log.json is missing (a run that was killed, e.g. by a
// GitHub Actions timeout, before reaching its own appendCost() call
// still gets billed by Apify but never gets logged locally).
const API = 'https://api.apify.com/v2';
const TOKEN = process.env.APIFY_TOKEN;
const SINCE = process.env.SINCE || '2026-12-07T00:00:00.000Z';
const UNTIL = process.env.UNTIL || new Date().toISOString();

async function fetchAllRuns() {
  const runs = [];
  let offset = 0;
  const limit = 200;
  for (;;) {
    const url = `${API}/actor-runs?my=1&desc=1&limit=${limit}&offset=${offset}&token=${encodeURIComponent(TOKEN)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`actor-runs fetch failed: ${res.status} ${res.statusText} — ${text.slice(0, 300)}`);
    }
    const json = await res.json();
    const items = json?.data?.items || [];
    runs.push(...items);
    if (items.length < limit) break;
    offset += limit;
    if (offset > 5000) break; // safety stop
  }
  return runs;
}

const since = new Date(SINCE).getTime();
const until = new Date(UNTIL).getTime();

const all = await fetchAllRuns();
const inRange = all.filter((r) => {
  const t = new Date(r.startedAt).getTime();
  return t >= since && t <= until;
});

let total = 0;
const byActor = {};
for (const r of inRange) {
  const cost = typeof r.usageTotalUsd === 'number' ? r.usageTotalUsd : 0;
  total += cost;
  byActor[r.actId] = byActor[r.actId] || { total: 0, count: 0, name: r.actId };
  byActor[r.actId].total += cost;
  byActor[r.actId].count += 1;
}

console.log(`Window: ${SINCE} to ${UNTIL}`);
console.log(`Total runs on account in this window: ${all.length}, in range: ${inRange.length}`);
console.log(`Total usageTotalUsd summed from actor-runs API: $${total.toFixed(4)}`);
console.log('\nBy actor:');
for (const [actId, stats] of Object.entries(byActor).sort((a, b) => b[1].total - a[1].total)) {
  let name = actId;
  try {
    const res = await fetch(`${API}/acts/${actId}?token=${encodeURIComponent(TOKEN)}`);
    if (res.ok) {
      const j = await res.json();
      name = `${j.data.username}/${j.data.name}`;
    }
  } catch {
    // leave name as the raw id
  }
  console.log(`  ${actId} (${name}): $${stats.total.toFixed(4)} (${stats.count} runs)`);
}

console.log('\nFull run list (startedAt, status, costUsd, durationSec, runId):');
for (const r of inRange.sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt))) {
  const durSec = r.finishedAt ? Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000) : null;
  console.log(
    `  ${r.startedAt}  ${String(r.status).padEnd(10)}  $${(r.usageTotalUsd ?? 0).toFixed(4).padStart(8)}  ${String(durSec ?? '?').padStart(6)}s  ${r.id}  (${r.actId})`
  );
}
