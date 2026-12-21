#!/usr/bin/env bash
# Build the demo media under assets/:
#   live.mp4      5 min of Big Buck Bunny at the shared profile (the live loop)
#   live-sei.mp4  live.mp4 with a SCTE-35 SEI on each break start (flow 1)
#   ad1..ad3.mp4  synthetic 10 s ads
# The ads are drawn with the system ffmpeg (drawtext) into a lossless
# intermediate, then encoded with the live profile, so they splice with it.
set -euo pipefail
. "$(dirname "$0")/env.sh"

AD_SECONDS="${AD_SECONDS:-10}"
LIVE_SECONDS="${LIVE_SECONDS:-300}"
FONT="${FONT:-/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf}"

mkdir -p "$ASSETS"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [[ ! -s "$ASSETS/live.mp4" ]]; then
	echo ">> live.mp4 (${LIVE_SECONDS} s of $(basename "$SOURCE_MP4"))"
	"$MOQ_FFMPEG" -hide_banner -loglevel error -y \
		-t "$LIVE_SECONDS" -i "$SOURCE_MP4" \
		-vf "scale=${VIDEO_W}:${VIDEO_H},fps=${VIDEO_FPS}" \
		"${VIDEO_ARGS[@]}" "${AUDIO_ARGS[@]}" \
		-movflags +faststart "$ASSETS/live.mp4"
fi

# n|background|tone Hz
ADS=("1|0xC0392B|440" "2|0x2471A3|660" "3|0x1E8449|880")

for spec in "${ADS[@]}"; do
	IFS='|' read -r n color tone <<<"$spec"
	out="$ASSETS/ad${n}.mp4"
	[[ -s "$out" ]] && continue
	echo ">> ad${n}.mp4 (${AD_SECONDS} s)"
	vf="drawtext=fontfile=${FONT}:text='AD ${n}':fontsize=220:fontcolor=white"
	vf+=":x=(w-tw)/2:y=(h-th)/2-80"
	vf+=",drawtext=fontfile=${FONT}:text='MOQ ad insertion demo - spot ${n}'"
	vf+=":fontsize=44:fontcolor=white@0.9:x=(w-tw)/2:y=h/2+90"
	vf+=",drawtext=fontfile=${FONT}:text='Qualabs - OpenMOQ'"
	vf+=":fontsize=32:fontcolor=white@0.75:x=(w-tw)/2:y=h/2+160"
	vf+=",drawtext=fontfile=${FONT}"
	vf+=":text='%{eif\\:${AD_SECONDS}-t\\:d}':fontsize=64"
	vf+=":fontcolor=white:box=1:boxcolor=black@0.4:boxborderw=16"
	vf+=":x=w-tw-48:y=48"
	"$SYS_FFMPEG" -hide_banner -loglevel error -y \
		-f lavfi -i "color=c=${color}:s=${VIDEO_W}x${VIDEO_H}:r=${VIDEO_FPS}:d=${AD_SECONDS}" \
		-f lavfi -i "sine=f=${tone}:sample_rate=48000:d=${AD_SECONDS}" \
		-filter_complex "[0:v]${vf}[v];[1:a]volume=0.3,aformat=channel_layouts=stereo[a]" \
		-map "[v]" -map "[a]" -c:v ffv1 -c:a pcm_s16le "$tmp/ad${n}.mkv"
	"$MOQ_FFMPEG" -hide_banner -loglevel error -y -i "$tmp/ad${n}.mkv" \
		"${VIDEO_ARGS[@]}" "${AUDIO_ARGS[@]}" \
		-movflags +faststart "$out"
done

# The encoder's side of flow 1: every break start is a whole second, an IDR
# frame (1 s GOP).
if [[ ! -s "$ASSETS/live-sei.mp4" ]]; then
	echo ">> live-sei.mp4 (SCTE-35 SEI on each break start)"
	"$TOOLS/sei-mark" "$ASSETS/live.mp4" "$ASSETS/live-sei.mp4" \
		"$BREAK_FIRST" "$BREAK_EVERY" "$BREAK_DURATIONS"
fi
