#!/usr/bin/env bash
# The Ed25519 key that signs the ad creative signaling records of a channel,
# made once. The page gets the public half as a JWK Set, outside MOQ
# (/api/config). Files in SIGN_DIR: NAME.pem, NAME.kid and NAME.jwks.json.
#
#   scripts/sign-key.sh NAME        # e.g. ads-live-sgai
set -euo pipefail
. "$(dirname "$0")/env.sh"

name="$1"
[[ -s "$SIGN_DIR/$name.jwks.json" ]] && exit 0
mkdir -p "$SIGN_DIR"
kid="$name-$(date +%F)"
(umask 077 && openssl genpkey -algorithm ed25519 -out "$SIGN_DIR/$name.pem" 2>/dev/null)
# The raw public key is the last 32 bytes of its DER form.
x="$(openssl pkey -in "$SIGN_DIR/$name.pem" -pubout -outform DER | tail -c 32 |
	openssl base64 -A | tr '+/' '-_' | tr -d '=')"
echo "$kid" >"$SIGN_DIR/$name.kid"
printf '{"keys":[{"kty":"OKP","crv":"Ed25519","x":"%s","kid":"%s","alg":"EdDSA","use":"sig"}]}\n' \
	"$x" "$kid" >"$SIGN_DIR/$name.jwks.json"
echo "signing key: $SIGN_DIR/$name.pem ($kid)"
