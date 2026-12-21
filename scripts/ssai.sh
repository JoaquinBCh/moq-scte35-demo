#!/usr/bin/env bash
# The ssai-server: reads the SCTE-35 of a live namespace and republishes it
# with the ads in place of the breaks. With SGAI=PREFIX it is the
# sgai-server: the live goes out untouched, plus an "insertions" track.
#
#   scripts/ssai.sh IN_NS OUT_NS
#
# Env: SOURCE (track, sei, emsg or any), SGAI (ads namespace prefix).
set -euo pipefail
. "$(dirname "$0")/env.sh"

read -r -a ads <<<"${ADS:-$(echo "$ASSETS"/ad*.mp4)}"
exec "$TOOLS/ssai-server" "$RELAY_URL" "$1" "$2" "${ads[@]}" \
	--insecure --source "${SOURCE:-any}" --monitor "127.0.0.1:$MONITOR_PORT" \
	${SGAI:+--sgai "$SGAI"}
