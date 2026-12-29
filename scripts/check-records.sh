#!/usr/bin/env bash
# Look at the ad creative signaling records of a channel from outside, as a
# viewer gets them from the relay, and say of each whether its signature and
# its contents are good. It takes the keys from the page's server, like the
# page. Exits with 1 if any record is bad or none came.
#
#   scripts/check-records.sh [NAMESPACE [SECONDS]]   # ads-live-ssai, 70
#
# A break comes every 60 s: less than that can see no record. To keep an eye
# on a channel, run it from cron.
set -euo pipefail
. "$(dirname "$0")/env.sh"

ns="${1:-ads-live-ssai}"
export PLAYA_DIR="$ROOT/deps/moq-playa"
timeout --preserve-status "${2:-70}" "$TOOLS/moq-scte35-probe" "$RELAY_URL" "$ns" \
	--insecure --quiet --events urn:svta:advertising-wg:ad-creative-signaling |
	node "$ROOT/web/check-records.mjs" "http://localhost:$WEB_PORT/api/keys" "${ns//-//}"
