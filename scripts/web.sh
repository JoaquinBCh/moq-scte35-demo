#!/usr/bin/env bash
# The demo page, http://localhost:WEB_PORT, served by the Vite of
# moq-playa. Extra arguments go to Vite (e.g. --host 0.0.0.0).
set -euo pipefail
. "$(dirname "$0")/env.sh"

export PLAYA_DIR="$ROOT/deps/moq-playa"
export RELAY_CERT_SHA256="$CERT_DIR/cert.sha256"
export SIGN_DIR BEACONS_URL RELAY_WT_URL WEB_PORT MONITOR_PORT
cd "$ROOT/web"
exec node "$PLAYA_DIR/examples/node_modules/vite/bin/vite.js" --config vite.config.mjs "$@"
