#!/usr/bin/env node
// Runs right after scan-clearance.mjs on the Mon-Sat daily cron, while
// STORE_BATCH_SIZE's schedule-conditional override in scan.yml is still
// set to the test value '1'. Reads this run's own result (scan-status.json
// for whether Home Depot blocked it, cost-log.json for its real cost and
// coverage) and decides the override's fate:
//   - blocked, cost-capped, or didn't cover all 8 stores -> not a valid
//     comparison -- revert to the '10' batched default.
//   - completed clean and genuinely cheaper than the prior batched
//     baseline ($1.015, the Dec 2026 8-store/storeBatchSize=10 run) ->
//     keep '1' as the permanent default.
//   - completed clean but not cheaper -> revert to '10'.
// Edits .github/workflows/scan.yml itself; the workflow's "Commit updated
// data" step picks up that edit alongside data/ in the same commit. A
// no-op (the test line is gone) once this has already resolved once.
import { readFile, writeFile } from 'node:fs/promises';

const WORKFLOW_FILE = '.github/workflows/scan.yml';
const BASELINE_COST_USD = 1.015; // the Dec 2026 8-store, storeBatchSize=10 local scan this test is judged against

const TEST_LINE =
  "          STORE_BATCH_SIZE: ${{ github.event.inputs.store_batch_size || (github.event.schedule == '0 11 * * 1-6' && '1') || '10' }}";
const KEEP_1_LINE = "          STORE_BATCH_SIZE: ${{ github.event.inputs.store_batch_size || '1' }}";
const REVERT_10_LINE = "          STORE_BATCH_SIZE: ${{ github.event.inputs.store_batch_size || '10' }}";

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const workflow = await readFile(WORKFLOW_FILE, 'utf8');
  if (!workflow.includes(TEST_LINE)) {
    console.log('store_batch_size test already resolved (or the line has since changed by hand) -- nothing to do.');
    return;
  }

  const status = await loadJson('data/scan-status.json', {});
  const blocked = status['daily-scan']?.blocked === true;

  const costLog = await loadJson('data/cost-log.json', { entries: [] });
  const lastDaily = [...costLog.entries].reverse().find((e) => e.job === 'daily-scan');

  if (blocked) {
    console.log(`Blocked by Home Depot this run (${status['daily-scan']?.message || 'no message'}) -- reverting STORE_BATCH_SIZE default to 10.`);
    await writeFile(WORKFLOW_FILE, workflow.replace(TEST_LINE, REVERT_10_LINE));
    return;
  }

  if (!lastDaily || lastDaily.costUsd == null) {
    console.log('No cost reported for this run -- leaving the test in place to try again next run.');
    return;
  }

  if (lastDaily.stoppedOnCostCap) {
    console.log(
      `Run hit the cost cap before finishing (reported ${lastDaily.costUsd}) -- not a valid comparison, reverting STORE_BATCH_SIZE default to 10.`
    );
    await writeFile(WORKFLOW_FILE, workflow.replace(TEST_LINE, REVERT_10_LINE));
    return;
  }

  if (lastDaily.storesTotal != null && lastDaily.storesAttempted !== lastDaily.storesTotal) {
    console.log(
      `Run only attempted ${lastDaily.storesAttempted}/${lastDaily.storesTotal} store(s) -- not a valid comparison, reverting STORE_BATCH_SIZE default to 10.`
    );
    await writeFile(WORKFLOW_FILE, workflow.replace(TEST_LINE, REVERT_10_LINE));
    return;
  }

  if (lastDaily.costUsd < BASELINE_COST_USD) {
    console.log(
      `store_batch_size=1 completed clean at $${lastDaily.costUsd} (vs $${BASELINE_COST_USD} batched baseline) -- cheaper, keeping it as the default.`
    );
    await writeFile(WORKFLOW_FILE, workflow.replace(TEST_LINE, KEEP_1_LINE));
  } else {
    console.log(
      `store_batch_size=1 completed clean at $${lastDaily.costUsd} -- not cheaper than the $${BASELINE_COST_USD} batched baseline, reverting to 10.`
    );
    await writeFile(WORKFLOW_FILE, workflow.replace(TEST_LINE, REVERT_10_LINE));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
