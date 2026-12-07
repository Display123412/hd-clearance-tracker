#!/usr/bin/env node
// One-off diagnostic: print an Apify run's status detail + console log tail.
// Not part of the regular pipeline -- for investigating a specific FAILED run.
const TOKEN = process.env.APIFY_TOKEN;
const RUN_ID = process.env.DIAGNOSE_RUN_ID;
const API = 'https://api.apify.com/v2';

async function main() {
  if (!TOKEN) throw new Error('Missing APIFY_TOKEN.');
  if (!RUN_ID) throw new Error('Set DIAGNOSE_RUN_ID.');

  const runRes = await fetch(`${API}/actor-runs/${RUN_ID}?token=${encodeURIComponent(TOKEN)}`);
  const runText = await runRes.text();
  console.log('--- RUN OBJECT ---');
  console.log(runText);

  const inputRes = await fetch(`${API}/actor-runs/${RUN_ID}/key-value-store/records/INPUT?token=${encodeURIComponent(TOKEN)}`).catch(() => null);
  if (inputRes) {
    console.log('--- INPUT ---');
    console.log(await inputRes.text());
  }

  console.log('--- LOG (tail) ---');
  const logRes = await fetch(`${API}/actor-runs/${RUN_ID}/log?token=${encodeURIComponent(TOKEN)}`);
  const logText = await logRes.text();
  console.log(logText.slice(-4000));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
