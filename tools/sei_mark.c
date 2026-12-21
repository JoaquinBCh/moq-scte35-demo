/*
 * sei-mark: write a copy of an H.264 MP4 with a SCTE-35 cue in an SEI on
 * the frame where each ad break starts. This is the encoder's side of
 * flow 1, done once offline: the result is published with the moq muxer
 * and -c copy, so the SEI reaches the ssai-server inside the video without
 * the muxer knowing about it.
 *
 *   sei-mark IN.mp4 OUT.mp4 FIRST EVERY DUR[,DUR...]
 *
 * A break starts FIRST seconds in and every EVERY seconds after that; the
 * durations (seconds) are used in turn. Each cue is an out-of-network
 * splice_insert with splice_immediate_flag (the frame that carries it is
 * the splice point), break_duration and auto_return. The cue goes on the
 * first video keyframe at or after the break start: encode with a fixed
 * GOP so that it lands on the second itself. Audio and every other frame
 * are copied unchanged.
 */
#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <libavformat/avformat.h>
#include <libavutil/mathematics.h>

#include <scte35/scte35.h>

#include "scte35_inband.h"

#define MAX_DURATIONS 16
#define SEI_NAL_MAX   (2 * ADS_SCTE35_MAX + 64)

struct plan {
	double first_s;
	double every_s;
	double dur_s[MAX_DURATIONS];
	size_t n_dur;
};

struct marker {
	struct plan plan;
	int video;              /* input stream index */
	int length_size;        /* avcC NAL length size */
	AVRational tb;
	unsigned next;          /* breaks marked so far */
	uint32_t event_id;
};

static int parse_seconds(const char *s, double *out)
{
	char *end;

	errno = 0;
	*out = strtod(s, &end);
	return errno || end == s || *out < 0 ? -1 : (int)(end - s);
}

static int parse_plan(char **argv, struct plan *p)
{
	const char *s = argv[2];
	int n;

	if (parse_seconds(argv[0], &p->first_s) < 0 ||
	    parse_seconds(argv[1], &p->every_s) < 0 || p->every_s <= 0)
		return -1;
	for (p->n_dur = 0; p->n_dur < MAX_DURATIONS; s += n + 1) {
		n = parse_seconds(s, &p->dur_s[p->n_dur]);
		if (n <= 0 || p->dur_s[p->n_dur] <= 0)
			return -1;
		p->n_dur++;
		if (s[n] != ',')
			return s[n] ? -1 : 0;
	}
	return -1;
}

static int64_t break_pts(const struct marker *m, unsigned i)
{
	double s = m->plan.first_s + i * m->plan.every_s;

	return av_rescale_q((int64_t)(s * 1e6), (AVRational){ 1, 1000000 },
			    m->tb);
}

static int make_cue(struct marker *m, double dur_s, uint8_t *section,
		    size_t *len)
{
	struct scte35_section sec;

	memset(&sec, 0, sizeof(sec));
	sec.command_type = SCTE35_CMD_SPLICE_INSERT;
	sec.insert.event_id = m->event_id;
	sec.insert.out_of_network = 1;
	sec.insert.immediate = 1;
	sec.insert.has_duration = 1;
	sec.insert.auto_return = 1;
	sec.insert.duration = (uint64_t)(dur_s * SCTE35_TICKS_PER_SEC);
	sec.insert.unique_program_id = 1;
	sec.insert.avail_num = 1;
	sec.insert.avails_expected = 1;
	return scte35_encode(&sec, section, ADS_SCTE35_MAX, len) == SCTE35_OK
		? 0 : -1;
}

/* Insert @nal (length-prefixed) before the first VCL NAL of @in into @out. */
static int insert_nal(const AVPacket *in, int length_size, const uint8_t *nal,
		      size_t nal_len, AVPacket *out)
{
	size_t pos = 0;
	size_t size = (size_t)in->size;

	while (pos + (size_t)length_size < size) {
		uint32_t len = 0;
		int type;

		for (int i = 0; i < length_size; i++)
			len = len << 8 | in->data[pos + i];
		type = in->data[pos + length_size] & 0x1f;
		if ((type >= 1 && type <= 5) ||
		    len > size - pos - (size_t)length_size)
			break;
		pos += (size_t)length_size + len;
	}
	if (av_new_packet(out, (int)(size + (size_t)length_size + nal_len)) < 0)
		return -1;
	if (av_packet_copy_props(out, in) < 0)
		return -1;
	memcpy(out->data, in->data, pos);
	for (int i = length_size - 1, v = (int)nal_len; i >= 0; i--, v >>= 8)
		out->data[pos + (size_t)i] = (uint8_t)(v & 0xff);
	memcpy(out->data + pos + length_size, nal, nal_len);
	memcpy(out->data + pos + length_size + nal_len, in->data + pos,
	       size - pos);
	return 0;
}

/* Mark @pkt when it is the keyframe that starts the next break. Returns 1
 * when @out holds the marked frame, 0 to write @pkt as it is, -1 on error. */
static int maybe_mark(struct marker *m, const AVPacket *pkt, AVPacket *out)
{
	uint8_t section[ADS_SCTE35_MAX];
	uint8_t nal[SEI_NAL_MAX];
	char b64[2 * ADS_SCTE35_MAX];
	size_t len, nal_len;
	double dur_s = m->plan.dur_s[m->next % m->plan.n_dur];

	if (pkt->stream_index != m->video || !(pkt->flags & AV_PKT_FLAG_KEY) ||
	    pkt->pts == AV_NOPTS_VALUE || pkt->pts < break_pts(m, m->next))
		return 0;
	if (make_cue(m, dur_s, section, &len) ||
	    ads_scte35_build_sei(section, len, nal, sizeof(nal), &nal_len) ||
	    insert_nal(pkt, m->length_size, nal, nal_len, out))
		return -1;
	scte35_base64_encode(section, len, b64, sizeof(b64));
	printf("%.3f\tevent %" PRIu32 "\t%.0f s\t%s\n",
	       pkt->pts * av_q2d(m->tb), m->event_id, dur_s, b64);
	m->next++;
	m->event_id++;
	return 1;
}

static int open_output(AVFormatContext *in, const char *path,
		       AVFormatContext **out)
{
	if (avformat_alloc_output_context2(out, NULL, "mp4", path) < 0)
		return -1;
	for (unsigned i = 0; i < in->nb_streams; i++) {
		AVStream *st = avformat_new_stream(*out, NULL);

		if (!st ||
		    avcodec_parameters_copy(st->codecpar,
					    in->streams[i]->codecpar) < 0)
			return -1;
		st->codecpar->codec_tag = 0;
		st->time_base = in->streams[i]->time_base;
	}
	if (avio_open(&(*out)->pb, path, AVIO_FLAG_WRITE) < 0)
		return -1;
	return 0;
}

static int copy_packets(AVFormatContext *in, AVFormatContext *out,
			struct marker *m)
{
	AVPacket *pkt = av_packet_alloc();
	AVPacket *marked = av_packet_alloc();
	int ret = -1;
	int rc;

	if (!pkt || !marked)
		goto out;
	while (av_read_frame(in, pkt) >= 0) {
		AVPacket *w = pkt;

		rc = maybe_mark(m, pkt, marked);
		if (rc < 0)
			goto out;
		if (rc)
			w = marked;
		av_packet_rescale_ts(w, in->streams[w->stream_index]->time_base,
				     out->streams[w->stream_index]->time_base);
		if (av_interleaved_write_frame(out, w) < 0)
			goto out;
		av_packet_unref(pkt);
		av_packet_unref(marked);
	}
	ret = 0;
out:
	av_packet_free(&pkt);
	av_packet_free(&marked);
	return ret;
}

int main(int argc, char **argv)
{
	AVFormatContext *in = NULL;
	AVFormatContext *out = NULL;
	AVDictionary *opts = NULL;
	struct marker m = { .event_id = 1 };
	const AVStream *vst;
	int ret = 1;

	if (argc != 6 || parse_plan(argv + 3, &m.plan)) {
		fprintf(stderr,
			"usage: %s IN.mp4 OUT.mp4 FIRST EVERY DUR[,DUR...]\n",
			argv[0]);
		return 2;
	}
	if (avformat_open_input(&in, argv[1], NULL, NULL) < 0 ||
	    avformat_find_stream_info(in, NULL) < 0) {
		fprintf(stderr, "cannot read %s\n", argv[1]);
		goto out;
	}
	m.video = av_find_best_stream(in, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
	if (m.video < 0 ||
	    in->streams[m.video]->codecpar->codec_id != AV_CODEC_ID_H264) {
		fprintf(stderr, "%s has no H.264 video\n", argv[1]);
		goto out;
	}
	vst = in->streams[m.video];
	m.tb = vst->time_base;
	m.length_size = ads_avcc_length_size(vst->codecpar->extradata,
					      (size_t)vst->codecpar->extradata_size);
	if (open_output(in, argv[2], &out)) {
		fprintf(stderr, "cannot create %s\n", argv[2]);
		goto out;
	}
	av_dict_set(&opts, "movflags", "+faststart", 0);
	if (avformat_write_header(out, &opts) < 0 || copy_packets(in, out, &m) ||
	    av_write_trailer(out) < 0) {
		fprintf(stderr, "cannot write %s\n", argv[2]);
		goto out;
	}
	fprintf(stderr, "%u breaks marked\n", m.next);
	ret = 0;
out:
	av_dict_free(&opts);
	if (out && out->pb)
		avio_closep(&out->pb);
	avformat_free_context(out);
	avformat_close_input(&in);
	return ret;
}
