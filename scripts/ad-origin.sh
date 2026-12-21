#!/usr/bin/env bash
# The ad server of SGAI: each ad is a VOD broadcast (ads/ads/adN) that it
# has the relay cache whole; the player fetches it from there. AD_MODE=live
# plays each ad live when the insertion timeline schedules it instead.
set -euo pipefail
. "$(dirname "$0")/env.sh"

read -r -a ads <<<"${ADS:-$(echo "$ASSETS"/ad*.mp4)}"
mode=()
[[ "${AD_MODE:-vod}" == vod ]] && mode=(--vod)
exec "$TOOLS/ad-origin" "$RELAY_URL" ads-live-sgai ads/ads "${ads[@]}" \
	"${mode[@]}" --insecure
