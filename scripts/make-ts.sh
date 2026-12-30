#!/usr/bin/env bash
# Flows 2 and 3 asset: assets/live-scte35.ts, the live loop as a broadcast
# feed reaches the encoder: an MPEG-TS with a SCTE-35 PID (stream_type 0x86).
#
#   1. ffmpeg (copy, no re-encode) lays 2 rounds of live.mp4 (10 min) into a
#      constant-rate TS, so there are null packets to inject into. One long
#      file instead of -stream_loop: a loop restarts the PTS the cues refer to.
#   2. TSDuck adds the SCTE-35 PID to the PMT (with the CUEI registration
#      FFmpeg's TS demuxer looks for) and injects one splice_insert per break,
#      pts_time on the IDR frame that starts it, sent SCTE35_LEAD_MS ahead and
#      repeated, as a playout does.
set -euo pipefail
. "$(dirname "$0")/env.sh"

TSP=tsp
if [[ -x "$TSDUCK/usr/bin/tsp" ]]; then
	TSP="$TSDUCK/usr/bin/tsp"
	export LD_LIBRARY_PATH="$TSDUCK/usr/lib:$TSDUCK/usr/lib/tsduck${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
	export TSPLUGINS_PATH="$TSDUCK/usr/lib/tsduck"
fi

FIRST="$BREAK_FIRST"
EVERY="$BREAK_EVERY"
DURATIONS="$BREAK_DURATIONS"
ROUNDS="${TS_ROUNDS:-2}"
LEAD_MS="${SCTE35_LEAD_MS:-5000}"
SCTE35_PID=0x0102

out="$TS_INPUT"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

for _ in $(seq "$ROUNDS"); do
	echo "file '$ASSETS/live.mp4'"
done >"$tmp/list.txt"
echo ">> $ROUNDS rounds of live.mp4 into a TS"
"$MOQ_FFMPEG" -hide_banner -loglevel error -y \
	-f concat -safe 0 -i "$tmp/list.txt" -c copy \
	-f mpegts -muxrate 3500k -mpegts_service_id 1 \
	-mpegts_pmt_start_pid 0x1000 -mpegts_start_pid 0x100 "$tmp/plain.ts"

# The splice PTS: the TS muxer starts the video a little after 0.
first_pts="$(ffprobe -v error -select_streams v -show_entries packet=pts \
	-read_intervals '%+#1' -of csv=p=0:nk=1 "$tmp/plain.ts" | tr -d ,)"
total="$(ffprobe -v error -show_entries format=duration -of csv=p=0 \
	"$tmp/plain.ts")"
echo ">> cues: first video PTS $first_pts, ${total%.*} s"

IFS=, read -r -a durs <<<"$DURATIONS"
{
	echo '<?xml version="1.0" encoding="UTF-8"?>'
	echo '<tsduck>'
	i=0
	for t in $(seq "$FIRST" "$EVERY" "${total%.*}"); do
		d="${durs[i % ${#durs[@]}]}"
		(( t + d < ${total%.*} )) || break
		cat <<EOF
  <splice_information_table>
    <splice_insert splice_event_id="$((i + 1))" out_of_network="true"
        pts_time="$((first_pts + t * 90000))" unique_program_id="1"
        avail_num="1" avails_expected="1">
      <break_duration auto_return="true" duration="$((d * 90000))"/>
    </splice_insert>
  </splice_information_table>
EOF
		i=$((i + 1))
	done
	echo '</tsduck>'
} >"$tmp/cues.xml"
echo ">> $(grep -c '<splice_insert' "$tmp/cues.xml") breaks, sent ${LEAD_MS} ms ahead"

"$TSP" \
	-I file "$tmp/plain.ts" \
	-P pmt --service 1 --add-registration 0x43554549 \
		--add-pid "$SCTE35_PID/0x86" \
	-P spliceinject --service 1 --pid "$SCTE35_PID" \
		--files "$tmp/cues.xml" --wait-first-batch \
		--start-delay "$LEAD_MS" --queue-size 200 \
		--max-file-size 1000000 \
	-O file "$out.part"
mv "$out.part" "$out"
echo ">> $out"
