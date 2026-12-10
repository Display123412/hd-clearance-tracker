#!/usr/bin/env bash
# Loops the 8 local stores for the sian.agency fallback, one at a time
# with a pause between -- same shape as scripts/run-store-loop.sh (used
# by the s_actors nightly/Sunday jobs) but calling
# scripts/fallback-scan-store.mjs instead. Deliberately NOT shared code
# with run-store-loop.sh: this is a separate, lighter-weight actor and
# target, and keeping it separate means nothing here can ever change
# s_actors' own loop behavior.
#
# Required env: STORES (space-separated store IDs), APIFY_TOKEN,
# MAX_TOTAL_CHARGE_USD (per-store cap, forwarded to
# fallback-scan-store.mjs).
# Optional env: MIN_PAUSE_MIN (default 10), MAX_PAUSE_MIN (default 15).
set -euo pipefail

: "${STORES:?STORES env var (space-separated store IDs) is required}"

MIN_PAUSE_MIN="${MIN_PAUSE_MIN:-10}"
MAX_PAUSE_MIN="${MAX_PAUSE_MIN:-15}"
PAUSE_SPAN_SEC=$(( (MAX_PAUSE_MIN - MIN_PAUSE_MIN) * 60 + 1 ))
PAUSE_FLOOR_SEC=$(( MIN_PAUSE_MIN * 60 ))

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

FIRST=1
for STORE_ID in $STORES; do
  if [ "$FIRST" != "1" ]; then
    PAUSE_SEC=$(( (RANDOM % PAUSE_SPAN_SEC) + PAUSE_FLOOR_SEC ))
    echo "Pausing ${PAUSE_SEC}s (~$(( PAUSE_SEC / 60 )) min) before store $STORE_ID..."
    sleep "$PAUSE_SEC"
  fi
  FIRST=0

  echo "::group::Fallback store $STORE_ID"
  STORE_ID="$STORE_ID" node scripts/fallback-scan-store.mjs || \
    echo "::warning::Fallback scan for store $STORE_ID exited non-zero; continuing to the next store."

  git add data/
  if git diff --cached --quiet; then
    echo "No data changes to commit for store $STORE_ID."
  else
    git commit -m "Fallback scan data (store $STORE_ID) [skip ci]"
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
      echo "::error::Failed to push fallback data for store $STORE_ID after 3 attempts."
    fi
  fi
  echo "::endgroup::"
done
