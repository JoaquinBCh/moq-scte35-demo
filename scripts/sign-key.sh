#!/usr/bin/env bash
# The Ed25519 key that signs the ad creative signaling records of a channel,
# made once. The page gets the public half as a JWK Set, outside MOQ
# (/api/config). Files in SIGN_DIR: NAME.pem, NAME.kid and NAME.jwks.json.
#
#   scripts/sign-key.sh NAME            # e.g. ads-live-sgai
#   scripts/sign-key.sh --rotate NAME   # a new key in place of the last one
#
# The set keeps the previous public key, for the records already out. The
# server signs with the new one from its next start.
set -euo pipefail
. "$(dirname "$0")/env.sh"

rotate=
[[ "$1" == --rotate ]] && { rotate=1; shift; }
name="$1"
jwks="$SIGN_DIR/$name.jwks.json"
[[ -s "$jwks" && -z "$rotate" ]] && exit 0
mkdir -p "$SIGN_DIR"
kid="$name-$(date +%F)"
previous=""
if [[ -s "$jwks" ]]; then
	# Two keys of one day need two names. The newest key comes first.
	kid="$name-$(date +%FT%H%M%S)"
	previous=",$(grep -o '{"kty"[^}]*}' "$jwks" | head -1)"
fi
(umask 077 && openssl genpkey -algorithm ed25519 -out "$SIGN_DIR/$name.pem.new" 2>/dev/null)
# The raw public key is the last 32 bytes of its DER form.
x="$(openssl pkey -in "$SIGN_DIR/$name.pem.new" -pubout -outform DER | tail -c 32 |
	openssl base64 -A | tr '+/' '-_' | tr -d '=')"
printf '{"keys":[{"kty":"OKP","crv":"Ed25519","x":"%s","kid":"%s","alg":"EdDSA","use":"sig"}%s]}\n' \
	"$x" "$kid" "$previous" >"$jwks.new"
mv "$jwks.new" "$jwks"
mv "$SIGN_DIR/$name.pem.new" "$SIGN_DIR/$name.pem"
echo "$kid" >"$SIGN_DIR/$name.kid"
echo "signing key: $SIGN_DIR/$name.pem ($kid)"
