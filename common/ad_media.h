/*
 * ad_media -- an ad file (MP4, H.264 + AAC) read whole into memory.
 *
 * Shared by the ssai-server, which splices the frames into a live stream,
 * and the ad-origin, which publishes each ad on its own namespace.
 */
#ifndef ADS_AD_MEDIA_H
#define ADS_AD_MEDIA_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { AD_VIDEO = 0, AD_AUDIO = 1 };

struct ad_frame {
	uint8_t *data;
	size_t len;
	int64_t ts_us;          /* from the ad's start */
	bool key;
};

struct ad {
	char name[32];                  /* file name without extension */
	struct ad_frame *frames[2];     /* [AD_VIDEO], [AD_AUDIO] */
	size_t count[2];
	int64_t duration_us;            /* video length: the slot it fills */
	uint8_t *video_config;          /* avcC */
	size_t video_config_len;
	uint8_t *audio_config;          /* AudioSpecificConfig */
	size_t audio_config_len;
	uint32_t width;
	uint32_t height;
	uint64_t framerate_millis;      /* 0 when unknown */
	uint32_t samplerate;            /* 0 when there is no audio */
	uint32_t channels;
	uint64_t video_bitrate;         /* bits/s, 0 when unknown */
	uint64_t audio_bitrate;
};

/* Read @path into @ad. The video must start on a keyframe. Returns 0, or -1
 * with a message on stderr. On failure @ad holds nothing to free. */
int ad_load(const char *path, struct ad *ad);

/* Free what ad_load() allocated. */
void ad_free(struct ad *ad);

#endif
