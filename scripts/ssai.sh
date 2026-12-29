#!/usr/bin/env bash
# The ssai-server: reads the SCTE-35 of a live namespace and republishes it
# with the ads in place of the breaks, plus an "ad-creative" track with what
# to report of each one. With SGAI=PREFIX it is the sgai-server: the live goes
# out untouched, and that track also says where the ads are.
#
#   scripts/ssai.sh IN_NS OUT_NS
#
# Env: SOURCE (track, sei, emsg or any), SGAI (ads namespace prefix).
set -euo pipefail
. "$(dirname "$0")/env.sh"

read -r -a ads <<<"${ADS:-$(echo "$ASSETS"/ad*.mp4)}"
"$ROOT/scripts/sign-key.sh" "$2"
signal=(--sign-key "$SIGN_DIR/$2.pem" --kid "$(<"$SIGN_DIR/$2.kid")"
	--beacons "$BEACONS_URL" --click-through "$CLICK_URL")
if [[ -n "${SGAI:-}" ]]; then
	signal+=(--sgai "$SGAI" --ads-relay "moqt://${RELAY_WT_URL#https://}")
fi
exec "$TOOLS/ssai-server" "$RELAY_URL" "$1" "$2" "${ads[@]}" \
	--insecure --source "${SOURCE:-any}" --monitor "127.0.0.1:$MONITOR_PORT" \
	"${signal[@]}"
