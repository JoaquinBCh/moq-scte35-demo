#!/usr/bin/env bash
# The moqx relay, in the foreground: UDP RELAY_PORT (4433), raw QUIC and
# WebTransport, path /moq-relay. RELAY_BIND is the address it listens on.
set -euo pipefail
. "$(dirname "$0")/env.sh"

"$ROOT/scripts/cert.sh"
sed -e "s|@RELAY_BIND@|${RELAY_BIND:-::}|" -e "s|@RELAY_PORT@|$RELAY_PORT|" -e "s|@RELAY_ADMIN_PORT@|$RELAY_ADMIN_PORT|" \
	-e "s|@CERT_DIR@|$CERT_DIR|g" "$ROOT/config/moqx.yaml" >"$BUILD/moqx-$RELAY_PORT.yaml"
exec "$MOQX_BIN" --config "$BUILD/moqx-$RELAY_PORT.yaml"
