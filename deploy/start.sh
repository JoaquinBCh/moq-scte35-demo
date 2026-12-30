#!/usr/bin/env bash
# The container's first program. It makes the broadcast feed the first time,
# waits for Caddy's certificate, runs the demo as the user "demo", and gives
# the public relay each new certificate that Caddy gets.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${DOMAIN:?}" "${PUBLIC_PORT:?}"
LOG_MAX=$((50 << 20))
export TS_ROUNDS="${TS_ROUNDS:-12}"
export TS_INPUT="$PWD/media/live-scte35-$TS_ROUNDS.ts"
# On localhost, to try the image, the relay uses the certificate that the demo
# makes for itself: moqx takes none without a subject, as Caddy's own are.
[[ "$DOMAIN" == localhost ]] || export PUBLIC_CERT_DIR="$PWD/build/cert-public"

as_demo() { setpriv --reuid demo --regid demo --init-groups env HOME=/home/demo "$@"; }

# Caddy keeps one directory per issuer; take the newest certificate. Returns 0
# if it is another than the one in use.
take_cert() {
	local crt

	[[ -n "${PUBLIC_CERT_DIR:-}" ]] || return 1
	crt="$(ls -t /caddy/caddy/certificates/*/"$DOMAIN/$DOMAIN.crt" 2>/dev/null | head -1)"
	[[ -s "$crt" && -s "${crt%.crt}.key" ]] || return 1
	cmp -s "$crt" "$PUBLIC_CERT_DIR/cert.pem" && return 1
	install -d -o demo -m 700 "$PUBLIC_CERT_DIR"
	install -o demo -m 600 "${crt%.crt}.key" "$PUBLIC_CERT_DIR/key.pem"
	install -o demo -m 600 "$crt" "$PUBLIC_CERT_DIR/cert.pem"
}

if [[ ! -s "$TS_INPUT" ]]; then
	echo "making the broadcast feed ($((TS_ROUNDS * 5)) minutes)"
	rm -rf media/*
	as_demo env TMPDIR="$PWD/media" scripts/make-ts.sh
fi
if [[ -n "${PUBLIC_CERT_DIR:-}" ]]; then
	echo "waiting for the certificate of $DOMAIN"
	# Left from before a restart, it can be good still.
	until take_cert || [[ -s "$PUBLIC_CERT_DIR/cert.pem" ]]; do
		sleep 2
	done
fi

as_demo scripts/demo.sh &
demo=$!
trap 'kill "$demo"' INT TERM
while kill -0 "$demo" 2>/dev/null; do
	sleep 60 &
	wait -n "$demo" "$!" || true
	if take_cert; then
		echo "new certificate"
		pkill -HUP -f 'moqx .*moqx-public.yaml' || true
	fi
	# demo.sh opens the logs to append: they can be emptied under it.
	find logs -name '*.log' -size "+${LOG_MAX}c" -exec truncate -s 0 {} +
done
wait "$demo"
