# MOQ SCTE-35 ad insertion demo

Ad insertion driven by SCTE-35 over MOQ, end to end, on the OpenMOQ stack:
[moq5](https://github.com/openmoq/moq5) (libmoq), FFmpeg with the `moq` muxer,
the [moqx](https://github.com/openmoq/moqx) relay and the
[moq-playa](https://github.com/openmoq/moq-playa) player.

An origin publishes a live stream with its SCTE-35 cues. A server reads the
cues and either splices the ads into the stream (SSAI) or tells the player
where they go (SGAI). In both, a signed track next to the media tells the
player which ads are on and what to report of each. The demo page shows each flow side by side: the input
on the left, what the viewer gets on the right, and the server's log below.

## Quick start

On Ubuntu 24.04 or later, with the [prerequisites](#prerequisites) installed:

```bash
git clone --recurse-submodules --shallow-submodules https://github.com/JoaquinBCh/moq-scte35-demo
cd moq-scte35-demo
scripts/setup.sh   # builds and generates everything, once
scripts/demo.sh    # runs the demo; Ctrl-C stops it
```

Then open **http://localhost:5180** in Chrome. The first break of
every tab comes 30 s after `demo.sh` starts.

| Tab | SCTE-35 carried as | Origin | Server | Viewer plays |
|---|---|---|---|---|
| 1 · SEI | H.264 SEI in the video frame | FFmpeg copies a video the encoder already marked | ssai-server | `ads/live/ssaisei` |
| 2 · TRACK | MSF event timeline track `scte35` | FFmpeg copies a broadcast TS with a SCTE-35 PID | ssai-server | `ads/live/ssai` |
| 3 · SGAI | `scte35` track in, `ad-creative` track out | the same as tab 2 | sgai-server + ad server | `ads/live/sgai` + `ads/ads/ad1..3` |

**SSAI (tabs 1 and 2).** The ssai-server republishes the live stream and, during
each break, replaces the live groups with the ad's. A plain moq-playa plays it:
no SCTE-35 reaches it. The live stream and the ads share one encoding profile
(H.264 High 720p30, 1 s GOP, AAC 48 kHz), so the server swaps groups without
transcoding. The ads being in the stream, a player cannot tell them from the
rest: an `ad-creative` track says when each one is on and what to report, and
the page makes those requests as the frames show.

**SGAI (tab 3).** The sgai-server leaves the media untouched. The record of
each break on its `ad-creative` track also says where the ads are. Each ad is a VOD broadcast that the ad server has the relay cache
whole. At the splice point the page fetches the ad from the relay (FETCH),
plays it, makes its tracking requests and returns to the live edge.

**Tabs 2 and 3 in detail.** FFmpeg reads the TS with `-copyts`, maps its SCTE-35
data stream (`-map 0:d`) and publishes every `splice_info_section` byte for
byte on a catalog track of its own. Each record is indexed to the splice point
on the video's timeline, following
[draft-wilaw-moq-scte35-event-timeline](https://datatracker.ietf.org/doc/draft-wilaw-moq-scte35-event-timeline/),
with the upper-case index key of MSF-02 (`M`):

```json
[{"M": 1797866427175, "data": {"scte35_payload": "/DAlAAAAAAAA..."}}]
```

The ssai-server subscribes to that track alone to know when to cut, and
leaves it out of its output.

**The ad creative signaling.** All three outputs carry an `ad-creative` track
with one signed record per break, as
[draft-riedl-moq-ad-creative-signaling-02](https://datatracker.ietf.org/doc/draft-riedl-moq-ad-creative-signaling/)
defines it: a splice point (`M`, ms on the video's timeline) and a SVTA 2053
"pod", with its times in seconds. This one is of tab 3:

```json
{"M": 1798560407632, "data": {"version": 2, "type": "pod", "payload": [{
  "duration": 10, "extensions": {"org.openmoq": {"resume": "live"}},
  "slots": [{
    "type": "linear", "start": 0, "duration": 10, "skipOffset": 3,
    "clickThrough": "https://example.com/",
    "identifiers": [{"scheme": "urn:com:example:ads:id", "value": "ad2"}],
    "media": [{"id": "ad2", "type": "application/moqt",
               "uri": "moqt://localhost:4433/moq-relay#msf:ads-ads-ad2--catalog"}],
    "tracking": [
      {"type": "impression", "urls": ["https://beacons.example/c/5b3b19fbba6a27f2/impression"]},
      {"type": "progress", "offset": 2, "urls": ["..."]}, ...]}],
  "tracking": [{"type": "podStart", "urls": ["..."]}, {"type": "podEnd", "urls": ["..."]}]}]},
 "sig": "eyJhbGciOiJFZERTQSIs..."}
```

- **In SSAI** there is no `media`, `skipOffset` or `extensions`, and no
  `pause`, `resume` or `skip` event: a live ad has none of that. The cuts fall
  on live keyframes, so the server works out from their spacing where they will
  fall and announces that. If one falls elsewhere, a record with the same `M`
  corrects it, but a viewer is about 0.3 s behind the server and can have
  reported the start by then. Tab 2 announces a break some 5 s ahead; in tab 1
  the cue comes with the frame, and so does the record. A cancelled break's
  record is taken off the track.
- **Where the ad is.** The draft was written for ads already spliced into the
  stream. For SGAI, the slot's `media` holds the ad's MSF URL
  (draft-ietf-moq-msf-02, 11.1), with the media type that
  draft-ietf-moq-transport-23 (16.2) registers for `moqt://` resources. Steven
  Riedl's draft does not say this yet, and SVTA 2053-1 (4.1) keeps `media` out
  of the payload, because DASH and HLS name it in the manifest. MOQ has no
  such place.
- **Tracking.** The record asks for the 19 event types of
  [SVTA 2053-1](https://www.svta.org/product/svta2053-1/) revision 1.0
  (Table 3). The player fires the timed ones on the frame on screen, and the
  rest when the viewer mutes, pauses, skips, expands or clicks, or the ad
  fails. `loaded` waits for the first frame. Requests leave after a random
  delay, in the order of their events: `podStart` before those of any ad it
  shows, `podEnd` last, and only if the last ad played to its end. An ad that
  the break end cuts carries the real offsets of its quartiles and no
  `complete`. An ad that the viewer joined midway is not measured.
- **Signature.** `scripts/sign-key.sh` makes an Ed25519 key per output the
  first time, and the page gets the public half from its own server, not from
  MOQ. The player ignores a record that does not verify: it does not track its
  ads, nor play them in SGAI. It tells the server which record and why, once,
  and also if the catalog has no `ad-creative` track; otherwise a refused
  record would look like an empty audience. A record that names a key the page
  does not have makes it ask for the keys again, once a minute at most.
- **Tracking endpoint.** The URLs name `beacons.example`, a host that does not
  exist; the page sends those requests to its own server (`/api/beacons`).
  `BEACONS_URL` sets a real https endpoint instead. One request stands for all
  those of the ad's measurement vendors, once per viewer and event: the
  endpoint fills in their VAST macros and holds them, so this demo calls
  nobody. The ssai-server also reports what it puts on air, which the endpoint
  counts apart and passes to no vendor.
- **Not done.** Verification scripts (`verifications`) are never run, and
  `trackingEvent` and `verification` records on their own are refused. The ads
  and their vendors are fixed: no ad server is asked, in VAST or otherwise. `$remote.tracking` is resolved, but our server does
  not publish it.

## Watching the tracking

- **All viewers**, below the player's own tracking (folded until you open it, and
  the page remembers which sections you fold): what the endpoint got for
  the tab's channel from every viewer and from the server, by event, break and
  ad, with the vendor requests held and the records that players refused.
- **HUD**, the button over the output (or `&hud=1`): whether the picture moves,
  how long after the server it shows, the next event due, the signature, and
  what became of the last minute's requests.
- `&fires=0` does everything but send the requests; `&jitter=0` sends them
  without the random delay.
- `scripts/check-records.sh ads-live-ssai` reads the records from the relay as
  a viewer does and checks their signatures and contents. It takes 70 s, to see
  at least one break, and exits with 1 if any is bad: run it from cron to keep
  an eye on a channel.
- `scripts/sign-key.sh --rotate ads-live-ssai` makes a new key. The server
  signs with it from its next start, which cuts its output; the player
  starts again by itself.

## What is in here

| Path | What |
|---|---|
| `tools/ssai_server.c` | the ssai-server; with `--sgai PREFIX`, the sgai-server. `--sign-key` adds the `ad-creative` track |
| `tools/ad_origin.c` | the SGAI ad server: one VOD broadcast per ad, warmed into the relay cache |
| `tools/sei_mark.c` | tab 1's encoder side: marks an MP4 with SCTE-35 SEI on each break start |
| `tools/moq_scte35_probe.c`, `tools/moq_vod_probe.c` | probes: SCTE-35 in a namespace (or, with `--events`, its event timelines), and what a VOD track gives by SUBSCRIBE or FETCH |
| `libscte35/` | SCTE-35 encode and decode |
| `common/ad_signal.c`, `common/record_sig.c` | the ad creative signaling records and their signature |
| `web/` | the demo page and its counters; `web/beacons.mjs` is the tracking endpoint and `web/vendors.mjs` the vendors behind it |
| `web/test/` | the page's tests, with the draft's test vectors: `scripts/test.sh` |
| `deploy/` | the image, and the script that puts it on a server |
| `scripts/` | setup, the whole demo, and one script per piece |
| `deps/moq5` | libmoq, with event timeline tracks in the media sender and receiver ([openmoq/moq5#93](https://github.com/openmoq/moq5/pull/93)) |
| `deps/FFmpeg` | FFmpeg whose `moq` muxer publishes an SCTE-35 data stream as an event timeline track |
| `deps/moq-playa` | the player, served with its Vite |

## Prerequisites

Linux on x86_64 or arm64 (tested on Ubuntu 24.04), and Chrome or another
browser with WebTransport and WebCodecs.

```bash
sudo apt install build-essential cmake ninja-build pkg-config git curl unzip \
  libssl-dev libx264-dev zlib1g-dev ffmpeg libavformat-dev libavcodec-dev \
  libavutil-dev fonts-dejavu-core
```

Node.js 20 or later (Ubuntu's own package is older: use
[nodejs.org](https://nodejs.org/en/download) or nvm) and pnpm
(`corepack enable`, or `npm install -g pnpm`). The system `ffmpeg` draws the ads (it needs the
`drawtext` filter, which Ubuntu's has); everything that touches MOQ uses the
FFmpeg built from `deps/FFmpeg`.

[TSDuck](https://tsduck.io/) builds the broadcast TS of tabs 2 and 3. On
Ubuntu 24.04 or 26.04 and Debian 13, `setup.sh` unpacks its release package
into `build/tsduck`, without installing it. Elsewhere, install it from
[tsduck.io/download](https://tsduck.io/download/) so that `tsp` is on the
`PATH`.

About 3 GB of disk: the builds take 1.3 GB, the media and the downloaded
Big Buck Bunny 0.7 GB.

## Setup

`setup.sh` checks the prerequisites and builds libmoq (with the picoquic and
picotls commits that moq5 pins), FFmpeg and the tools, downloads moqx v0.4.0-rc3, installs moq-playa's
packages, makes the relay's certificate and generates the media: 5 minutes of
[Big Buck Bunny](https://peach.blender.org/) (downloaded, 275 MB), three
synthetic ads, the SEI-marked copy and a 10 minute TS with SCTE-35 (260 MB).
Everything goes to `build/` and `assets/`. It takes a while the first time;
run it again any time, it skips what is done.

## Run

```bash
scripts/demo.sh
```

Then open **http://localhost:5180** and pick a tab. The first break
of every tab is 30 s after start, then one every 60 s, 10 and 15 s long in
turn. `demo.sh` writes each piece's log to `logs/` and stops everything with
Ctrl-C.

`demo.sh servers` brings up only the relay, the page, the ad server and the
SSAI/SGAI servers; `demo.sh publishers` only the two origins. Run them in two
terminals, or replace the origins with your own publisher (next section). A
server whose input is missing or ends exits and is started again, so it picks
up whatever publishes next.

Ports (UDP 4433 for the relay, TCP 5180 for the page, UDP 5040 on localhost
for the servers' log) can be changed with `RELAY_PORT`, `WEB_PORT` and
`MONITOR_PORT`; the break schedule with `BREAK_FIRST`, `BREAK_EVERY` and
`BREAK_DURATIONS` before `setup.sh` (see `scripts/env.sh`).

## Use your own publisher

Start the servers with `scripts/demo.sh servers` and publish with the FFmpeg
that `setup.sh` built, `build/ffmpeg/ffmpeg`: it has the `moq` muxer, which a
stock FFmpeg does not. The servers read two namespaces (the muxer turns `-` into
`/`):

| `-moq_namespace` | What it carries | Tabs |
|---|---|---|
| `ads-live-track` | video, audio and a SCTE-35 track, from an MPEG-TS with a SCTE-35 PID | 2 · TRACK, 3 · SGAI |
| `ads-live-sei` | H.264 with SCTE-35 in SEI, as `tools/sei_mark.c` writes it | 1 · SEI |

For SSAI the live stream has to match the ads' encoding, because the server
swaps whole groups: H.264 High, 1280x720, 30 fps, one keyframe a second, no
B-frames, and AAC 48 kHz stereo. For example, from your own TS:

```bash
build/ffmpeg/ffmpeg -re -copyts -i feed.ts -map 0:v -map 0:a -map 0:d \
  -c:v libx264 -preset veryfast -tune zerolatency -profile:v high -pix_fmt yuv420p \
  -s 1280x720 -r 30 -g 30 -keyint_min 30 -sc_threshold 0 -bf 0 \
  -b:v 2500k -maxrate 2500k -bufsize 2500k -x264-params repeat-headers=1 \
  -c:a aac -ar 48000 -ac 2 -b:a 128k -c:d copy \
  -f moq -moq_namespace ads-live-track -tls_verify 0 -moq_packaging loc \
  -moq_scte35_track scte35 moqt://localhost:4433/moq-relay
```

`-copyts` keeps the PTS that the cues' `pts_time` refers to, and `-map 0:d`
takes the SCTE-35 stream, which the muxer publishes on the `scte35` track.

From another machine, point the origins at the relay with
`RELAY_URL=moqt://HOST:4433/moq-relay scripts/demo.sh publishers`.

## Open the page from another machine

Serve the page on the network and give it the relay's address:

```bash
RELAY_HOST=192.168.1.10 scripts/demo.sh --host 0.0.0.0
```

WebTransport needs a secure context, which plain `http://192.168.1.10:5180`
is not. In Chrome on the other machine, add that origin to
`chrome://flags/#unsafely-treat-insecure-origin-as-secure` and relaunch. Open
TCP 5180 and UDP 4433 in the firewall if there is one.

## Put it on a server

`deploy/deploy.sh ubuntu@IP` puts the whole demo on a Linux machine, with a
real certificate and a link for anyone to watch: see
[deploy/README.md](deploy/README.md).

## Known issues

- **A publisher can drop after a burst of groups nobody subscribes to.** When
  a track that a publisher pushed to moqx (PUBLISH) has no subscriber, moqx
  sends a REQUEST_UPDATE (forward=0) each time one of its subgroups ends,
  without waiting for the answer to the previous one. libmoq allows one
  outstanding (MAX_REQUEST_UPDATES = 1) and closes the session with
  TOO_MANY_REQUEST_UPDATES (0x1b), as draft-ietf-moq-transport says it must;
  FFmpeg reports "Relay closed the session". One group at a time is answered
  in time; several back to back are not. An event timeline writes each record
  in a group of its own, so it shows when several SCTE-35 records go out
  together, for example cues queued before the video's first keyframe. With
  4 records written at once on an event track with no subscriber, the session
  closed 3 times in 4. Reproduced on a moqx snapshot before v0.4.0-rc3; the
  code is the same in moqx main at `0e366e19`. `demo.sh` starts whatever
  stops again, and the page starts that player again.
- **The TS of tabs 2 and 3 lasts 10 minutes.** It is one file instead of a
  loop because a looped TS restarts the PTS the cues refer to. When it ends,
  `demo.sh` starts it again, the servers pick it up, and those two tabs stop for
  some 10 seconds: the page starts a player again when its picture stops for 8. For a longer one, `TS_ROUNDS=12
  scripts/make-ts.sh` makes an hour (5 minutes a round).
- **The servers do not reconnect.** They exit when their input is missing or
  ends, or when the relay goes away, and `demo.sh` starts them again.
- **The certificate lasts 13 days** (WebTransport accepts at most 14 for a
  certificate given by hash). `relay.sh` makes a new one when it starts and
  the current one ends within a day.

## License

Apache 2.0, see [LICENSE](LICENSE). The submodules in `deps/` keep their own
licenses; the FFmpeg that `setup.sh` builds is GPL v3 (it is configured with
`--enable-gpl --enable-version3`, for x264 and libmoq).

## Credits

Big Buck Bunny © 2008 Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
