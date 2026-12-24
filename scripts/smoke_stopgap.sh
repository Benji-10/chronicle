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

# The suite is dependency-free (the Neon client is imported lazily by the
# function itself, never by the tests) — plain `node --test`, Node 20+.
node --test test/functions.test.mjs

echo "PASS: stopgap backend smoke test"
