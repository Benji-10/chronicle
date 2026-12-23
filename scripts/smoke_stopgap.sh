#!/usr/bin/env bash
# Stopgap backend smoke test: the Netlify Function that serves /api/* against
# Neon (docs/STOPGAP.md) — router, auth, note semantics and Python-interop
# vectors, all against an in-memory store.
#
# Usage: scripts/smoke_stopgap.sh
set -euo pipefail

cd "$(dirname "$0")/../netlify/functions"

if [ ! -d node_modules ]; then
  echo "installing function dependencies (first run)…"
  npm install --no-audit --no-fund
fi

npm test --silent

echo "PASS: stopgap backend smoke test"
