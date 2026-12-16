#!/usr/bin/env bash
# Phase 3 smoke test: retrieval evaluation and research mode (spec §6) end
# to end against a real server.
#
# Boots the API with a throwaway archive, then verifies:
#   - ranked search with evidence scores (search refinement, spec §10 Phase 3)
#   - the substring baseline behind CHRONICLE_RETRIEVER=substring
#   - research mode (spec §6.4): recorded counts, cancelled plans separated,
#     "when did I last" answers, date filters, citations, incompleteness flag
#   - retrieval configuration surfaced via /api/config (spec §6.2)
#   - the evaluation harness runs and its regression guard passes
#     (BM25 must not fall below the substring baseline)
#
# Usage: scripts/smoke_phase3.sh [python-interpreter]  (default: python3)
set -euo pipefail

PYTHON="${1:-python3}"
PORT="${PORT:-8915}"
BASE="http://127.0.0.1:${PORT}"
ARCHIVE="$(mktemp -d /tmp/chronicle-phase3-XXXXXX)"
REPORTS="$(mktemp -d /tmp/chronicle-phase3-reports-XXXXXX)"
SERVER_PID=""
REPO="$(cd "$(dirname "$0")/.." && pwd)"

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$ARCHIVE" "$REPORTS"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

start_server() {
  "$PYTHON" -m uvicorn chronicle.main:app --app-dir "$REPO/backend" \
    --port "$PORT" --log-level warning &
  SERVER_PID=$!
  for _ in $(seq 1 40); do
    curl -sf "$BASE/api/health" >/dev/null && return 0
    sleep 0.25
  done
  fail "API did not start"
}

stop_server() {
  [ -n "$SERVER_PID" ] || return 0
  kill "$SERVER_PID" 2>/dev/null || true
  # Wait until the port is actually released, otherwise the health check
  # of the next server can be answered by the old one.
  for _ in $(seq 1 40); do
    kill -0 "$SERVER_PID" 2>/dev/null || break
    sleep 0.25
  done
  SERVER_PID=""
}

# --- start the API ----------------------------------------------------------
export CHRONICLE_ARCHIVE="$ARCHIVE"
start_server

# --- seed the archive --------------------------------------------------------
"$PYTHON" - "$ARCHIVE" <<'PYEOF'
import sys
from pathlib import Path

root = Path(sys.argv[1])
notes = {
    "Daily/2026/03/2026-03-14.md":
        "# Saturday, 14 March 2026\n\nbadminton with Arpit and Maya — won.\n",
    "Daily/2026/03/2026-03-21.md":
        "# Saturday, 21 March 2026\n\nLong chess game with Quynn at the café.\n",
    "Daily/2026/03/2026-03-28.md":
        "# Saturday, 28 March 2026\n\nWas going to play badminton but the court was closed. Never happened.\n",
    "Daily/2026/04/2026-04-02.md":
        "# Thursday, 2 April 2026\n\nClimbing with Quynn — led my first route.\n",
    "Daily/2026/04/2026-04-07.md":
        "# Tuesday, 7 April 2026\n\nBadminton with Arpit. Best racket session in months, won 21–9.\n",
    "Daily/2026/04/2026-04-18.md":
        "# Saturday, 18 April 2026\n\nMuseum with Maya, then ramen.\n",
    "People/Arpit.md": "# Arpit\n\nBadminton partner and old flatmate.\n",
    "People/Quynn.md": "# Quynn\n\nClimbing and chess partner.\n",
    "Activities/badminton.md": "# Badminton\n\nWeekly badminton, usually Tuesdays.\n",
}
for rel, body in notes.items():
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
print("seeded")
PYEOF

get() { curl -sf "$BASE$1"; }

# --- 1. ranked search (spec §10 Phase 3: search refinement) ------------------
TOP=$(get "/api/search?q=badminton%20racket%20session" | "$PYTHON" -c "
import json, sys
hits = json.load(sys.stdin)
assert hits, 'no hits'
assert hits[0]['path'] == 'Daily/2026/04/2026-04-07.md', hits[0]['path']
assert hits[0]['score'] > 0.0, 'expected a positive BM25 score'
print(hits[0]['path'])")
[ "$TOP" = "Daily/2026/04/2026-04-07.md" ] || fail "ranked search: $TOP"

LIMITED=$(get "/api/search?q=badminton&limit=1" | "$PYTHON" -c "import json,sys; print(len(json.load(sys.stdin)))")
[ "$LIMITED" = "1" ] || fail "limit: $LIMITED"

EMPTY=$(get "/api/search?q=zzz-unmatched-term" | "$PYTHON" -c "import json,sys; print(len(json.load(sys.stdin)))")
[ "$EMPTY" = "0" ] || fail "no-hit search: $EMPTY"

# --- 2. research mode (spec §6.4–6.5) -----------------------------------------
AGG=$(get "/api/research?q=How%20many%20times%20did%20I%20play%20badminton%3F" | "$PYTHON" -c "
import json, sys
r = json.load(sys.stdin)
assert r['mode'] == 'aggregate', r['mode']
assert r['counted'] == 2, r['counted']            # 03-14 and 04-07
assert r['cancelledCount'] == 1, r['cancelledCount']  # 03-28, evidence only
assert '2 recorded entries' in r['summary'], r['summary']
assert r['mayBeIncomplete'] is True
assert all(set(e) >= {'path', 'day', 'excerpt', 'cancelled'} for e in r['entries'])
cancelled = [e['path'] for e in r['entries'] if e['cancelled']]
assert cancelled == ['Daily/2026/03/2026-03-28.md'], cancelled
print('ok')")
[ "$AGG" = "ok" ] || fail "research aggregate: $AGG"

LAST=$(get "/api/research?q=When%20did%20I%20last%20see%20Arpit%3F" | "$PYTHON" -c "
import json, sys
r = json.load(sys.stdin)
assert r['mode'] == 'when-last', r['mode']
assert '2026-04-07' in r['summary'], r['summary']
print('ok')")
[ "$LAST" = "ok" ] || fail "research when-last: $LAST"

APRIL=$(get "/api/research?q=climbing%20with%20Quynn%20in%20April" | "$PYTHON" -c "
import json, sys
r = json.load(sys.stdin)
assert r['dateFilter']['label'] == 'April 2026', r['dateFilter']
paths = [e['path'] for e in r['entries']]
assert paths == ['Daily/2026/04/2026-04-02.md'], paths  # date filter, no leakage
print('ok')")
[ "$APRIL" = "ok" ] || fail "research date filter: $APRIL"

# --- 3. retrieval configuration (spec §6.2) -----------------------------------
CONFIG=$(get "/api/config" | "$PYTHON" -c "
import json, sys
r = json.load(sys.stdin)['retrieval']
assert r['retriever'] == 'bm25', r
assert r['embeddingModel'] is None, r
assert r['notes'] >= 9, r
print('ok')")
[ "$CONFIG" = "ok" ] || fail "config retrieval block: $CONFIG"

# --- 4. evaluation harness + regression guard --------------------------------
(cd "$REPO/backend" && "$PYTHON" -m eval.run --out "$REPORTS" --check) \
  || fail "evaluation harness or regression guard failed"
GUARD=$(cd "$REPO/backend" && "$PYTHON" -c "
import json, sys
r = json.load(open('$REPORTS/report.json'))
base = r['retrievers']['substring']['overall']['recall']
best = r['retrievers']['bm25']['overall']['recall']
assert best > base, (base, best)
print(f'ok bm25 {best:.3f} > substring {base:.3f}')")
echo "$GUARD" | grep -q "^ok bm25" || fail "regression guard comparison: $GUARD"

# --- 5. the substring baseline stays selectable --------------------------------
stop_server
CHRONICLE_RETRIEVER=substring start_server
BASELINE=$(get "/api/search?q=badminton%20with%20Arpit" | "$PYTHON" -c "
import json, sys
hits = json.load(sys.stdin)
# Whole-string matching: exactly the notes containing the phrase — the
# chess, climbing, ramen and People pages are absent (that is the baseline
# behaviour this retriever exists to document).
paths = sorted(h['path'] for h in hits)
assert paths == [
    'Daily/2026/03/2026-03-14.md',
    'Daily/2026/04/2026-04-07.md',
], paths
print('ok')")
[ "$BASELINE" = "ok" ] || fail "substring baseline: $BASELINE"

echo "PASS: phase 3 retrieval evaluation smoke test"
