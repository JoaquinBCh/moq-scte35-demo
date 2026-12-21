#include "ad_media.h"

#include <libavformat/avformat.h>
#include <libavutil/mathematics.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int push_frame(struct ad *ad, int kind, const AVPacket *pkt,
		      int64_t ts_us)
{
	struct ad_frame *f;
	size_t n = ad->count[kind];

	f = realloc(ad->frames[kind], (n + 1) * sizeof(*f));
	if (!f)
		return -1;
	ad->frames[kind] = f;
	f[n].data = malloc(pkt->size);
	if (!f[n].data)
		return -1;
	memcpy(f[n].data, pkt->data, pkt->size);
	f[n].len = pkt->size;
	f[n].ts_us = ts_us;
	f[n].key = kind == AD_AUDIO || (pkt->flags & AV_PKT_FLAG_KEY);
	ad->count[kind] = n + 1;
	return 0;
}

static int copy_config(const AVCodecParameters *p, uint8_t **out, size_t *len)
{
	if (p->extradata_size <= 0)
		return 0;
	*out = malloc(p->extradata_size);
	if (!*out)
		return -1;
	memcpy(*out, p->extradata, p->extradata_size);
	*len = p->extradata_size;
	return 0;
}

static int describe(AVFormatContext *fc, int vi, int ai, struct ad *ad)
{
	const AVStream *vs = fc->streams[vi];
	const AVCodecParameters *v = vs->codecpar;

	if (copy_config(v, &ad->video_config, &ad->video_config_len) < 0)
		return -1;
	ad->width = v->width;
	ad->height = v->height;
	ad->video_bitrate = v->bit_rate > 0 ? (uint64_t)v->bit_rate : 0;
	if (vs->avg_frame_rate.num > 0 && vs->avg_frame_rate.den > 0)
		ad->framerate_millis = av_rescale(1000, vs->avg_frame_rate.num,
						  vs->avg_frame_rate.den);
	if (ai >= 0) {
		const AVCodecParameters *a = fc->streams[ai]->codecpar;

		if (copy_config(a, &ad->audio_config, &ad->audio_config_len) < 0)
			return -1;
		ad->samplerate = a->sample_rate;
		ad->channels = a->ch_layout.nb_channels;
		ad->audio_bitrate = a->bit_rate > 0 ? (uint64_t)a->bit_rate : 0;
	}
	return 0;
}

int ad_load(const char *path, struct ad *ad)
{
	AVFormatContext *fc = NULL;
	AVPacket *pkt = NULL;
	int vi, ai, ret = -1;
	int64_t first[2] = { AV_NOPTS_VALUE, AV_NOPTS_VALUE };
	const char *base = strrchr(path, '/');

	memset(ad, 0, sizeof(*ad));
	snprintf(ad->name, sizeof(ad->name), "%s", base ? base + 1 : path);
	if (strrchr(ad->name, '.'))
		*strrchr(ad->name, '.') = '\0';

	if (avformat_open_input(&fc, path, NULL, NULL) < 0 ||
	    avformat_find_stream_info(fc, NULL) < 0) {
		fprintf(stderr, "ad %s: cannot open\n", path);
		goto out;
	}
	vi = av_find_best_stream(fc, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
	ai = av_find_best_stream(fc, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
	if (vi < 0) {
		fprintf(stderr, "ad %s: no video\n", path);
		goto out;
	}
	if (describe(fc, vi, ai, ad) < 0)
		goto out;

	pkt = av_packet_alloc();
	if (!pkt)
		goto out;
	while (av_read_frame(fc, pkt) >= 0) {
		int kind = pkt->stream_index == vi ? AD_VIDEO :
			   pkt->stream_index == ai ? AD_AUDIO : -1;

		if (kind >= 0 && pkt->pts != AV_NOPTS_VALUE) {
			AVRational tb = fc->streams[pkt->stream_index]->time_base;
			int64_t us = av_rescale_q(pkt->pts, tb, AV_TIME_BASE_Q);

			if (first[kind] == AV_NOPTS_VALUE)
				first[kind] = us;
			if (push_frame(ad, kind, pkt, us - first[kind]) < 0) {
				av_packet_unref(pkt);
				goto out;
			}
		}
		av_packet_unref(pkt);
	}
	if (ad->count[AD_VIDEO] < 2 || !ad->frames[AD_VIDEO][0].key) {
		fprintf(stderr, "ad %s: video must start on a keyframe\n", path);
		goto out;
	}
	/* The slot: last video frame plus one frame duration. */
	ad->duration_us = ad->frames[AD_VIDEO][ad->count[AD_VIDEO] - 1].ts_us +
			  (ad->frames[AD_VIDEO][1].ts_us -
			   ad->frames[AD_VIDEO][0].ts_us);
	fprintf(stderr, "ad %s: %zu video + %zu audio frames, %.3f s\n",
		ad->name, ad->count[AD_VIDEO], ad->count[AD_AUDIO],
		ad->duration_us / 1e6);
	ret = 0;
out:
	if (ret < 0)
		ad_free(ad);
	av_packet_free(&pkt);
	avformat_close_input(&fc);
	return ret;
}

void ad_free(struct ad *ad)
{
	for (int k = 0; k < 2; k++) {
		for (size_t i = 0; i < ad->count[k]; i++)
			free(ad->frames[k][i].data);
		free(ad->frames[k]);
	}
	free(ad->video_config);
	free(ad->audio_config);
	memset(ad, 0, sizeof(*ad));
}
