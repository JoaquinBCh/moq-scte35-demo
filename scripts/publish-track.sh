#!/usr/bin/env bash
# Flows 2 and 3: a broadcast TS with a SCTE-35 PID (assets/live-scte35.ts).
# FFmpeg copies it as it is: the TS demuxer hands the PID over as a data
# stream, and the moq muxer publishes each section on its own MSF event
# timeline track, "scte35". -copyts keeps the packets on the TS clock the
# sections refer to. A TS declares no bitrates, which the catalog needs:
# -b:v/-b:a set them on the copied streams, nothing is re-encoded.
# The TS lasts 1 h: run this again to start over.
set -euo pipefail
. "$(dirname "$0")/env.sh"

exec "$MOQ_FFMPEG" -hide_banner -nostdin -loglevel info \
	-re -copyts -i "${TS_INPUT:-$ASSETS/live-scte35.ts}" \
	-map 0:v -map 0:a -map 0:d -c copy -b:v 2500k -b:a 128k \
	-f moq -moq_namespace ads-live-track -moq_insecure 1 -moq_packaging loc \
	-moq_scte35_track scte35 \
	"$RELAY_URL"
