#!/usr/bin/env bash
# Scans a list of stores one at a time, with a random pause between each,
# committing and pushing after every single store -- not just at the end
# -- so a later store's failure, a Home Depot block mid-loop, or this
# job simply running into GitHub's 6-hour ceiling never loses an earlier
# store's already-paid-for results.
#
# Stops the rest of this loop for the night as soon as ANY store (this
# loop's own, or another parallel job's -- see check-blocked-tonight.mjs,
# which checks every job's record, not just this one's) hits Home Depot's
# anti-bot block.
#
# Required env: STORES (space-separated store IDs), SCAN_JOB_NAME,
# INCLUDE_SITEWIDE, INCLUDE_BIG_TICKET, SCAN_COST_CAP_USD, APIFY_TOKEN.
# Optional env: MIN_PAUSE_MIN (default 30), MAX_PAUSE_MIN (default 40),
# SOFT_BUDGET_MIN (default 320 -- keep comfortably under the job's own
# timeout-minutes, e.g. 350, so a push-in-progress is never cut off mid-
# store by GitHub's hard kill).
set -euo pipefail

: "${STORES:?STORES env var (space-separated store IDs) is required}"
: "${SCAN_JOB_NAME:?SCAN_JOB_NAME env var is required}"

MIN_PAUSE_MIN="${MIN_PAUSE_MIN:-30}"
MAX_PAUSE_MIN="${MAX_PAUSE_MIN:-40}"
SOFT_BUDGET_SEC=$(( ${SOFT_BUDGET_MIN:-320} * 60 ))
PAUSE_SPAN_SEC=$(( (MAX_PAUSE_MIN - MIN_PAUSE_MIN) * 60 + 1 ))
PAUSE_FLOOR_SEC=$(( MIN_PAUSE_MIN * 60 ))

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

FIRST=1
for STORE_ID in $STORES; do
  if [ "$FIRST" != "1" ]; then
    if [ "$SECONDS" -ge "$SOFT_BUDGET_SEC" ]; then
      echo "::warning::Time budget exhausted ($(( SECONDS / 60 )) min elapsed) -- stopping before store $STORE_ID. It'll be covered on a later run."
      break
    fi
    PAUSE_SEC=$(( (RANDOM % PAUSE_SPAN_SEC) + PAUSE_FLOOR_SEC ))
    echo "Pausing ${PAUSE_SEC}s (~$(( PAUSE_SEC / 60 )) min) before store $STORE_ID..."
    sleep "$PAUSE_SEC"
  fi
  FIRST=0

  echo "::group::Store $STORE_ID ($SCAN_JOB_NAME)"

  JOB_NAME="$SCAN_JOB_NAME" node scripts/check-blocked-tonight.mjs
  SKIP=$(grep '^skip=' "$GITHUB_OUTPUT" | tail -1 | cut -d= -f2)
  if [ "$SKIP" = "true" ]; then
    echo "Stopping this loop -- already blocked tonight."
    echo "::endgroup::"
    break
  fi

  STORE_ID="$STORE_ID" node scripts/scan-clearance.mjs || \
    echo "::warning::Scan for store $STORE_ID exited non-zero; continuing to the next store."

  git add data/
  if git diff --cached --quiet; then
    echo "No data changes to commit for store $STORE_ID."
  else
    git commit -m "Update clearance data (store $STORE_ID, $SCAN_JOB_NAME) [skip ci]"
    pushed=0
    for attempt in 1 2 3; do
      if git pull --rebase --no-edit -q && git push; then
        pushed=1
        break
      fi
      echo "Push attempt $attempt/3 failed, retrying in 5s..."
      git rebase --abort >/dev/null 2>&1 || true
      sleep 5
    done
    if [ "$pushed" != "1" ]; then
      echo "::error::Failed to push data for store $STORE_ID after 3 attempts -- this store's results were not saved."
    fi
  fi
  echo "::endgroup::"
done
