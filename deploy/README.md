# Put the demo on a server

One Linux machine runs everything, in two containers: Caddy (TLS, the page and
its API) and the demo (relays, servers, origins). Anyone with the link can
watch; nobody outside the machine can publish.

| Port | What |
|---|---|
| TCP 80, 443 | Caddy: the certificate, the page, the tracking endpoint |
| UDP 443 | the relay (WebTransport) |
| TCP 22 | ssh, for `deploy.sh` |

## On AWS Lightsail

With the [AWS CLI](https://aws.amazon.com/cli/) and a role that can use
Lightsail, one command creates the machine, deploys and prints the link, and
another deletes it all:

```bash
export AWS_PROFILE=...                  # aws sso login --use-device-code
deploy/lightsail.sh up
deploy/lightsail.sh down
```

It lets ssh in only from the address you run it from: run `up` again if that
changes. Without the CLI, by hand:

1. **Create the instance** at https://lightsail.aws.amazon.com: Linux/Unix, OS
   only, **Ubuntu 24.04 LTS**, dual-stack (public IPv4), the plan with **2 GB**
   of memory. Pick the region closest to who will watch.
2. **Networking, Static IP**: create one and attach it, so that the address
   survives a restart. It is free while it is attached.
3. **Networking, IPv4 Firewall**, add two rules: HTTPS (TCP 443) and
   **Custom, UDP, 443**. Keep SSH and HTTP (TCP 80), which are already open.
4. **Get the SSH key**: Account, SSH keys, download the region's default key;
   then `chmod 600 KEY.pem`.
5. **Deploy**, from the machine where `scripts/setup.sh` has run:

   ```bash
   deploy/deploy.sh -i KEY.pem ubuntu@IP
   ```

   It builds the image (several minutes the first time), installs Docker on the
   server, sends the image (some 550 MB) and prints the link:
   `https://A-B-C-D.sslip.io`, for the address A.B.C.D.

Run it again to update the demo: viewers' pages reload by themselves.

**A domain of your own.** Point an A record at the IP and add it at the end:
`deploy/deploy.sh -i KEY.pem ubuntu@IP demo.example.com`. sslip.io is shared by
many people and Let's Encrypt limits the certificates of each domain per week,
so it can refuse one there. `ACME_EMAIL=you@example.com` before the command
makes Caddy try ZeroSSL too.

**Cost.** Lightsail charges for an instance while it exists, also when it is
stopped: delete it when the demo is over, and the static IP with it, which is
charged once it is not attached. A viewer takes some 2.4 GB an hour.

## On the server

```bash
cd ~/moq-scte35-demo
sudo docker compose ps
sudo docker compose logs -f                                  # both containers
sudo docker compose exec demo tail -n 50 logs/ssai-track.log # one piece
sudo docker compose restart demo
sudo docker compose down      # stop; add -v to drop the feed, keys and certificate
```

## Try the image here

```bash
docker build -t moq-scte35-demo -f deploy/Dockerfile .
cd deploy && DOMAIN=localhost HTTP_PORT=8180 HTTPS_PORT=8543 RELAY_UDP_PORT=4543 \
  docker compose up
```

Then https://localhost:8543, and accept Caddy's certificate.

## How it differs from `scripts/demo.sh`

- **Two relays.** The servers and origins use one that listens on localhost.
  Viewers use a second one (`config/moqx-public.yaml`), which takes everything
  from the first and lets them read under `ads/` and nothing else.
- **No Vite.** `web/serve.mjs` serves the built page. It does not let anyone
  zero the counters, and keeps viewers' browsers out of them.
- **An hour of feed.** The TS of tabs 2 and 3 is made on the server, the first
  time it starts. When it ends the players start again by themselves.
