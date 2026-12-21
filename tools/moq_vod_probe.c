/*
 * moq-vod-probe -- what a relay gives a late subscriber of a VOD track.
 *
 * Subscribes to the video track of NS from group 0 (SUBSCRIBE with an
 * AbsoluteStart {0,0} filter, the way a player starts a VOD track) and,
 * with "fetch", also asks for groups 0..N with a standalone FETCH. Prints
 * each group as it arrives, with the way it came (live, fetch) and the
 * media time of its first object.
 *
 * usage: moq-vod-probe URL NS [sub|fetch] [--insecure]
 */
#include <moq/endpoint.h>
#include <moq/location.h>
#include <moq/media_receiver.h>

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define NS_PARTS_MAX 16
#define RUN_US       6000000
#define FETCH_GROUPS 64

static size_t split_namespace(char *buf, moq_bytes_t *parts, size_t max)
{
	size_t n = 0;

	for (char *tok = strtok(buf, "-/"); tok && n < max;
	     tok = strtok(NULL, "-/")) {
		parts[n].data = (const uint8_t *)tok;
		parts[n].len = strlen(tok);
		n++;
	}
	return n;
}

static int64_t now_us(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static bool bytes_is(moq_bytes_t b, const char *s)
{
	return b.len == strlen(s) && !memcmp(b.data, s, b.len);
}

static const char *origin(uint32_t o)
{
	return o == MOQ_MEDIA_DELIVERY_FETCH ? "fetch" :
	       o == MOQ_MEDIA_DELIVERY_FILL ? "fill" : "live";
}

static void on_track(moq_media_receiver_t *rx, const moq_media_track_event_t *ev,
		     moq_media_track_t **video, bool fetch)
{
	if (ev->kind == MOQ_MEDIA_TRACK_ADDED && ev->desc &&
	    bytes_is(ev->desc->name, "video") && !*video) {
		moq_media_receiver_track_subscribe_cfg_t sc;
		moq_location_filter_cfg_t loc;

		moq_media_receiver_track_subscribe_cfg_init_sized(&sc,
								  sizeof(sc));
		moq_location_filter_cfg_init(&loc);
		loc.kind = MOQ_LOCATION_FILTER_ABSOLUTE_START;
		sc.location = &loc;
		*video = ev->track;
		printf("video: isLive=%d, subscribe AbsoluteStart {0,0}: %s\n",
		       ev->desc->is_live,
		       moq_strerror(moq_media_receiver_subscribe_track(
			       rx, ev->track, &sc)));
		if (fetch) {
			moq_media_fetch_cfg_t fc;

			moq_media_fetch_cfg_init(&fc);
			fc.end_group = getenv("FETCH_END") ?
				       strtoull(getenv("FETCH_END"), NULL, 10) :
				       FETCH_GROUPS;
			printf("fetch groups 0..%" PRIu64 ": %s\n", fc.end_group,
			       moq_strerror(moq_media_receiver_fetch_track(
				       rx, ev->track, &fc)));
		}
	} else if (ev->kind == MOQ_MEDIA_TRACK_FETCH_CREATED ||
		   ev->kind == MOQ_MEDIA_TRACK_FETCH_TERMINAL) {
		printf("fetch %s (request %" PRIu64 ", reason %u, error %u/%"
		       PRIu64 ")\n",
		       ev->kind == MOQ_MEDIA_TRACK_FETCH_CREATED ? "sent" :
		       "ended", ev->initiating_request_id,
		       (unsigned)ev->fill_reason,
		       (unsigned)ev->fill_error_domain,
		       (uint64_t)ev->fill_error_code);
	}
}

int main(int argc, char **argv)
{
	moq_endpoint_cfg_t ec;
	moq_endpoint_t *ep = NULL;
	moq_media_receiver_cfg_t rcfg;
	moq_media_receiver_t *rx = NULL;
	moq_bytes_t parts[NS_PARTS_MAX];
	moq_media_track_t *video = NULL;
	char ns[256];
	bool fetch = false, insecure = false;
	int64_t t0, last_group = -1;
	unsigned count[2] = { 0, 0 };

	if (argc < 3) {
		fprintf(stderr, "usage: %s URL NS [sub|fetch] [--insecure]\n",
			argv[0]);
		return 2;
	}
	for (int i = 3; i < argc; i++) {
		if (!strcmp(argv[i], "fetch"))
			fetch = true;
		else if (!strcmp(argv[i], "--insecure"))
			insecure = true;
	}
	moq_endpoint_cfg_init_sized(&ec, sizeof(ec));
	ec.url = moq_bytes_cstr(argv[1]);
	ec.insecure_skip_verify = insecure;
	if (moq_endpoint_connect(&ec, &ep) != MOQ_OK) {
		fprintf(stderr, "connect failed\n");
		return 1;
	}
	snprintf(ns, sizeof(ns), "%s", argv[2]);
	moq_media_receiver_cfg_init_live(&rcfg);
	rcfg.endpoint = NULL;
	rcfg.namespace_.parts = parts;
	rcfg.namespace_.count = split_namespace(ns, parts, NS_PARTS_MAX);
	rcfg.auto_subscribe = false;
	if (moq_media_receiver_attach(ep, &rcfg, &rx) != MOQ_OK) {
		fprintf(stderr, "receiver attach failed\n");
		return 1;
	}
	t0 = now_us();
	while (now_us() - t0 < RUN_US) {
		moq_media_track_event_t ev;
		moq_media_object_t o;

		while (moq_media_receiver_poll_track(rx, &ev, sizeof(ev)) ==
		       MOQ_OK)
			on_track(rx, &ev, &video, fetch);
		while (moq_media_receiver_poll_object(rx, &o, sizeof(o)) ==
		       MOQ_OK) {
			if (o.track == video && (int64_t)o.group_id != last_group) {
				printf("%6.3f s  group %3" PRIu64 " object %3"
				       PRIu64 "  %-5s  t=%.3f s\n",
				       (now_us() - t0) / 1e6, o.group_id,
				       o.object_id, origin(o.delivery_origin),
				       o.presentation_time_us / 1e6);
				last_group = (int64_t)o.group_id;
			}
			if (o.track == video)
				count[o.delivery_origin ==
				      MOQ_MEDIA_DELIVERY_FETCH]++;
			moq_media_object_cleanup(&o);
		}
		moq_media_receiver_wait(rx, 20000);
	}
	printf("video objects: %u live/fill, %u fetch\n", count[0],
	       count[1]);
	moq_media_receiver_destroy(rx);
	moq_endpoint_stop(ep);
	moq_endpoint_destroy(ep);
	return 0;
}
