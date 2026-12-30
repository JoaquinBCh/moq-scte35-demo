#!/usr/bin/env bash
# Bring up the demo. Logs go to logs/. Ctrl-C stops everything it started.
#
#   scripts/demo.sh [--host 0.0.0.0]             # everything
#   scripts/demo.sh servers [--host 0.0.0.0]     # relay, page, ad server and
#                                                # the SSAI/SGAI servers
#   scripts/demo.sh publishers                   # the two FFmpeg origins
#
# With PUBLIC_PORT set, viewers come in by a second relay on that port, which
# lets them watch and not publish, and the page is the built one (see deploy/).
#
# With `servers` alone, publish to the relay with your own FFmpeg (see
# README). A server whose input is missing or ends exits and is started again,
# so it picks up the next publisher; an origin that ends (the TS lasts 10 min)
# is started again too.
set -euo pipefail
. "$(dirname "$0")/env.sh"

MODE=all
case "${1:-}" in
all | servers | publishers) MODE="$1"; shift ;;
esac

S="$ROOT/scripts"
declare -A CMD PID
CMD[relay]="$S/relay.sh"
CMD[web]="$S/web.sh $*"
CMD[sei]="$S/publish-sei.sh"
CMD[track]="$S/publish-track.sh"
CMD[ssai-sei]="env SOURCE=sei $S/ssai.sh ads-live-sei ads-live-ssaisei"
CMD[ssai-track]="env SOURCE=track $S/ssai.sh ads-live-track ads-live-ssai"
CMD[sgai]="env SOURCE=track SGAI=ads/ads $S/ssai.sh ads-live-track ads-live-sgai"
CMD[ads]="$S/ad-origin.sh"
BASE=(relay web ads)
if [[ -n "$PUBLIC_PORT" ]]; then
	CMD[web]="$S/web.sh serve"
	CMD[door]="$S/relay-public.sh"
	BASE=(relay door web ads)
fi
SERVERS=(ssai-sei ssai-track sgai)
ORIGINS=(sei track)
case "$MODE" in
all) ORDER=("${BASE[@]}" "${ORIGINS[@]}" "${SERVERS[@]}") ;;
servers) ORDER=("${BASE[@]}" "${SERVERS[@]}") ;;
publishers) ORDER=("${ORIGINS[@]}") ;;
esac

mkdir -p "$LOGS"

start() {
	${CMD[$1]} >>"$LOGS/$1.log" 2>&1 &
	PID[$1]=$!
}

halt() {
	local p="${PID[$1]:-}"

	[[ -n "$p" ]] && kill "$p" 2>/dev/null && wait "$p" 2>/dev/null || true
	PID[$1]=""
}

alive() { [[ -n "${PID[$1]:-}" ]] && kill -0 "${PID[$1]}" 2>/dev/null; }

is_server() { [[ " ${SERVERS[*]} " == *" $1 "* ]]; }

cleanup() {
	trap - INT TERM EXIT
	echo "stopping"
	for ((i = ${#ORDER[@]} - 1; i >= 0; i--)); do
		halt "${ORDER[i]}"
	done
	exit 0
}
[[ -x "$MOQX_BIN" && -x "$TOOLS/ssai-server" && -s "$TS_INPUT" ]] || {
	echo "run scripts/setup.sh first" >&2
	exit 1
}
trap cleanup INT TERM EXIT

echo "starting $MODE (logs in $LOGS)"
for p in "${ORDER[@]}"; do
	start "$p"
	printf '  %s\n' "$p"
	[[ "$p" == web ]] && sleep 2
done
echo
case "$MODE" in
all | servers)
	echo "open http://localhost:$WEB_PORT  (Ctrl-C to stop)"
	[[ "$MODE" == servers ]] &&
		echo "the servers wait for ads-live-sei and ads-live-track on $RELAY_URL"
	;;
publishers) echo "publishing to $RELAY_URL  (Ctrl-C to stop)" ;;
esac

while sleep 2; do
	for p in "${ORDER[@]}"; do
		alive "$p" && continue
		# A server without input exits at once: restart it quietly.
		is_server "$p" || echo "$p exited: starting it again"
		start "$p"
	done
done
