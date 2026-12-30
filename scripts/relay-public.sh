#!/usr/bin/env bash
# The relay for strangers, in the foreground: UDP PUBLIC_PORT (on
# PUBLIC_BIND), read-only, fed by the relay of relay.sh. PUBLIC_CERT_DIR has its cert.pem and key.pem; on
# SIGHUP it reads them again.
set -euo pipefail
. "$(dirname "$0")/env.sh"

conf="$BUILD/moqx-public.yaml"
rm -f "$conf"
(umask 077 && sed -e "s|@PUBLIC_BIND@|${PUBLIC_BIND:-::}|" -e "s|@PUBLIC_PORT@|$PUBLIC_PORT|" -e "s|@RELAY_PORT@|$RELAY_PORT|" \
	-e "s|@PUBLIC_ADMIN_PORT@|$PUBLIC_ADMIN_PORT|" -e "s|@CERT_DIR@|${PUBLIC_CERT_DIR:-$CERT_DIR}|g" \
	-e "s|@SECRET@|$(openssl rand -hex 32)|" "$ROOT/config/moqx-public.yaml" >"$conf")
exec "$MOQX_BIN" --config "$conf"
