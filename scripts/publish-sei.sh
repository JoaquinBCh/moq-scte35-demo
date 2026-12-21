#!/usr/bin/env bash
# Flow 1: the live loop with its SCTE-35 cues already in H.264 SEI
# (assets/live-sei.mp4, marked by sei-mark). FFmpeg only copies it: the SEI
# travels inside the video and the moq muxer does not know it is there.
set -euo pipefail
. "$(dirname "$0")/env.sh"

exec "$MOQ_FFMPEG" -hide_banner -nostdin -loglevel info \
	-re -stream_loop -1 -i "$ASSETS/live-sei.mp4" -c copy \
	-f moq -moq_namespace ads-live-sei -moq_insecure 1 -moq_packaging loc \
	"$RELAY_URL"
