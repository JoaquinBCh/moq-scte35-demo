#!/usr/bin/env bash
# The page's unit tests, with the vitest of moq-playa.
set -euo pipefail
. "$(dirname "$0")/env.sh"

cd "$ROOT/web"
exec "$ROOT/deps/moq-playa/node_modules/.bin/vitest" run --root . "$@"
