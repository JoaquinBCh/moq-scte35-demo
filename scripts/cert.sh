#!/usr/bin/env bash
# Self-signed certificate for the relay. The page passes its SHA-256 to
# WebTransport (serverCertificateHashes), which takes only ECDSA
# certificates valid for at most 14 days: this makes a new one when the
# current one is missing or ends within a day.
set -euo pipefail
. "$(dirname "$0")/env.sh"

cert="$CERT_DIR/cert.pem"
if [[ -s "$cert" ]] && openssl x509 -in "$cert" -noout -checkend 86400 >/dev/null; then
	exit 0
fi
mkdir -p "$CERT_DIR"
san="DNS:localhost,IP:127.0.0.1,IP:::1"
for ip in $(hostname -I 2>/dev/null); do
	[[ "$ip" == *.*.*.* ]] && san+=",IP:$ip"
done
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
	-days 13 -subj /CN=localhost -addext "subjectAltName=$san" \
	-keyout "$CERT_DIR/key.pem" -out "$cert" 2>/dev/null
openssl x509 -in "$cert" -outform der | openssl dgst -sha256 -r |
	cut -d' ' -f1 >"$CERT_DIR/cert.sha256"
echo "certificate: $cert (valid 13 days)"
