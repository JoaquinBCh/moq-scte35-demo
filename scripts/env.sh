# Shared settings for the scripts. Source it: `. scripts/env.sh`.
# Every value can be overridden from the environment.

ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BUILD="${BUILD:-$ROOT/build}"
ASSETS="${ASSETS:-$ROOT/assets}"
LOGS="${LOGS:-$ROOT/logs}"

MOQ_PREFIX="$BUILD/prefix"
MOQ_FFMPEG="${MOQ_FFMPEG:-$BUILD/ffmpeg/ffmpeg}"
SYS_FFMPEG="${SYS_FFMPEG:-ffmpeg}"
TOOLS="$BUILD/tools"
MOQX_BIN="${MOQX_BIN:-$BUILD/moqx/bin/moqx}"
CERT_DIR="$BUILD/cert"
SIGN_DIR="$BUILD/keys"
TSDUCK="$BUILD/tsduck"

RELAY_HOST="${RELAY_HOST:-localhost}"
RELAY_PORT="${RELAY_PORT:-4433}"
RELAY_ADMIN_PORT="${RELAY_ADMIN_PORT:-9669}"
RELAY_URL="${RELAY_URL:-moqt://localhost:$RELAY_PORT/moq-relay}"
RELAY_WT_URL="${RELAY_WT_URL:-https://$RELAY_HOST:$RELAY_PORT/moq-relay}"
# The relay that viewers use when strangers can reach it (relay-public.sh);
# empty: they use the one above.
PUBLIC_PORT="${PUBLIC_PORT:-}"
PUBLIC_ADMIN_PORT="${PUBLIC_ADMIN_PORT:-9670}"
WEB_PORT="${WEB_PORT:-5180}"
MONITOR_PORT="${MONITOR_PORT:-5040}"

# Where the ad-creative records send the tracking requests. The default never
# leaves the demo: the page hands requests for that host to its own server
# (/api/beacons). Set it to a real https endpoint to use that instead.
BEACONS_URL="${BEACONS_URL:-https://beacons.example}"
# The page that a click on an ad opens.
CLICK_URL="${CLICK_URL:-https://example.com/}"

SOURCE_URL="${SOURCE_URL:-https://download.blender.org/demo/movies/BBB/bbb_sunflower_1080p_30fps_normal.mp4.zip}"
SOURCE_MP4="${SOURCE_MP4:-$ASSETS/source/bbb_sunflower_1080p_30fps_normal.mp4}"

# The broadcast feed of flows 2 and 3 (make-ts.sh).
TS_INPUT="${TS_INPUT:-$ASSETS/live-scte35.ts}"

# Breaks in the content (SEI and TS assets): FIRST s, then
# every EVERY s, with these durations in turn.
BREAK_FIRST="${BREAK_FIRST:-30}"
BREAK_EVERY="${BREAK_EVERY:-60}"
BREAK_DURATIONS="${BREAK_DURATIONS:-10,15}"

# One encoding profile for the live feed and every ad, so SSAI can splice
# groups without transcoding.
VIDEO_W=1280
VIDEO_H=720
VIDEO_FPS=30
GOP_FRAMES=30
VIDEO_ARGS=(
	-c:v libx264 -preset veryfast -tune zerolatency
	-profile:v high -level:v 3.1 -pix_fmt yuv420p
	-r "$VIDEO_FPS" -g "$GOP_FRAMES" -keyint_min "$GOP_FRAMES"
	-sc_threshold 0 -bf 0
	-b:v 2500k -maxrate 2500k -bufsize 2500k
	-x264-params repeat-headers=1
)
AUDIO_ARGS=(-c:a aac -profile:a aac_low -ar 48000 -ac 2 -b:a 128k)
