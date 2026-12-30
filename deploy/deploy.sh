#!/usr/bin/env bash
# Put the demo on a server: builds the image here, sends it over ssh and
# starts it. Run it again to update. See deploy/README.md.
#
#   deploy/deploy.sh [-i SSH_KEY] USER@HOST [DOMAIN]
#
# DOMAIN must resolve to the server. With an IPv4 as HOST it can be left out:
# A-B-C-D.sslip.io does. Env: ACME_EMAIL, TS_ROUNDS (5 minutes of feed each).
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=moq-scte35-demo
ssh_opts=(-o ServerAliveInterval=15)
if [[ "${1:-}" == -i ]]; then
	ssh_opts+=(-i "${2:?}")
	shift 2
fi
target="${1:?usage: deploy/deploy.sh [-i SSH_KEY] USER@HOST [DOMAIN]}"
host="${target#*@}"
domain="${2:-}"
if [[ -z "$domain" ]]; then
	[[ "$host" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "give a DOMAIN too: $host is not an IPv4" >&2; exit 2; }
	domain="${host//./-}.sslip.io"
fi
[[ "$domain" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "bad DOMAIN: $domain" >&2; exit 2; }
[[ "${ACME_EMAIL:-}" =~ ^[^[:space:]\'\"\$]*$ ]] || { echo "bad ACME_EMAIL" >&2; exit 2; }
[[ "${TS_ROUNDS:-12}" =~ ^[0-9]+$ ]] || { echo "bad TS_ROUNDS" >&2; exit 2; }

on_server() { ssh "${ssh_opts[@]}" "$target" "$@"; }

for f in assets/live.mp4 assets/live-sei.mp4 assets/ad1.mp4 deps/moq5/CMakeLists.txt deps/FFmpeg/configure; do
	[[ -s "$f" ]] || { echo "$f is missing: run scripts/setup.sh first" >&2; exit 1; }
done

echo "== image (several minutes the first time)"
docker build --platform linux/amd64 -t "$IMAGE" -f deploy/Dockerfile .

echo "== server"
on_server 'bash -s' <<'EOS'
set -euo pipefail
[[ "$(uname -m)" == x86_64 ]] || { echo "the image is for x86_64" >&2; exit 1; }
if ! sudo docker compose version >/dev/null 2>&1; then
	sudo apt-get update -q </dev/null
	sudo DEBIAN_FRONTEND=noninteractive apt-get install -yq docker.io docker-compose-v2 </dev/null
fi
# QUIC needs larger UDP buffers than the default.
printf 'net.core.rmem_max=8388608\nnet.core.wmem_max=8388608\n' |
	sudo tee /etc/sysctl.d/60-moq.conf >/dev/null
sudo sysctl -q -p /etc/sysctl.d/60-moq.conf
mkdir -p ~/moq-scte35-demo
EOS

# By its layers: `docker save` and `load` can give one image two ids.
layers="{{json .RootFS.Layers}}{{json .Config}}"
if [[ "$(on_server "sudo docker image inspect -f '$layers' $IMAGE 2>/dev/null" || true)" == \
	"$(docker image inspect -f "$layers" "$IMAGE")" ]]; then
	echo "the server already has this image"
else
	echo "== sending the image ($(docker image inspect -f '{{.Size}}' "$IMAGE" | numfmt --to=iec))"
	docker save "$IMAGE" | gzip -1 | on_server 'gunzip | sudo docker load'
fi

echo "== start"
tar c -C deploy compose.yaml Caddyfile | on_server 'tar x -C ~/moq-scte35-demo'
printf '%s\n' "DOMAIN=$domain" "TS_ROUNDS=${TS_ROUNDS:-12}" \
	"CADDY_GLOBAL=${ACME_EMAIL:+email $ACME_EMAIL}" |
	on_server 'cat >~/moq-scte35-demo/.env'
on_server 'cd ~/moq-scte35-demo && sudo docker compose up -d --remove-orphans &&
	sudo docker image prune -f >/dev/null'

echo "== waiting for https://$domain (the first time it makes the feed and gets a certificate)"
for _ in $(seq 60); do
	if curl -fsS -m 5 "https://$domain/api/config" >/dev/null 2>&1; then
		echo "ready: https://$domain"
		exit 0
	fi
	sleep 5
done
echo "no answer yet. Are TCP 80 and 443 and UDP 443 open in the firewall? The logs:" >&2
on_server 'cd ~/moq-scte35-demo && sudo docker compose logs --tail 30' >&2
exit 1
