/*
 * moq-scte35-probe -- subscribe to a MOQ broadcast and report every SCTE-35
 * cue found in-band (H.264 SEI in LOC objects, emsg in CMAF objects).
 *
 * usage: moq-scte35-probe URL NAMESPACE [--insecure] [--quiet]
 *                         [--events TYPE]
 *   NAMESPACE  fields joined by '-' or '/', e.g. ads-live
 *   --events   instead, subscribe only to the event timeline tracks of this
 *              eventType and print each object as it is, one per line
 *
 * Output: one JSON line per cue, plus a short status line every 5 s
 * unless --quiet. Exit with Ctrl-C.
 */
#include <moq/endpoint.h>
#include <moq/media_receiver.h>

#include <scte35/scte35.h>

#include "scte35_inband.h"

#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define NS_PARTS_MAX   16
#define MAX_TRACKS     16
#define WAIT_US        200000
#define STATUS_EVERY_S 5

static volatile sig_atomic_t stop;

static void on_signal(int sig)
{
	(void)sig;
	stop = 1;
}

struct track_info {
	moq_media_track_t *handle;
	char name[64];
	int length_size;
	uint64_t objects;
	uint64_t cues;
};

struct probe {
	struct track_info tracks[MAX_TRACKS];
	size_t ntracks;
	const char *events;             /* eventType to print; NULL: cues */
};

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

static struct track_info *find_track(struct probe *p, moq_media_track_t *h)
{
	for (size_t i = 0; i < p->ntracks; i++)
		if (p->tracks[i].handle == h)
			return &p->tracks[i];
	return NULL;
}

static bool is_event_type(const moq_media_track_desc_t *d, const char *type)
{
	return d->event_type.len == strlen(type) &&
	       !memcmp(d->event_type.data, type, d->event_type.len);
}

static void on_track_event(struct probe *p, moq_media_receiver_t *rx,
			   const moq_media_track_event_t *ev)
{
	struct track_info *t;
	size_t n;

	if (ev->kind == MOQ_MEDIA_CATALOG_READY) {
		fprintf(stderr, "catalog ready\n");
		return;
	}
	if (ev->kind != MOQ_MEDIA_TRACK_ADDED || !ev->desc ||
	    p->ntracks == MAX_TRACKS)
		return;
	if (p->events) {
		if (is_event_type(ev->desc, p->events) &&
		    moq_media_receiver_subscribe_track(rx, ev->track, NULL) !=
		    MOQ_OK)
			fprintf(stderr, "event track: cannot subscribe\n");
		return;
	}
	t = &p->tracks[p->ntracks++];
	memset(t, 0, sizeof(*t));
	t->handle = ev->track;
	n = ev->desc->name.len < sizeof(t->name) - 1 ? ev->desc->name.len
						     : sizeof(t->name) - 1;
	memcpy(t->name, ev->desc->name.data, n);
	t->length_size = ads_avcc_length_size(ev->desc->codec_config.data,
					       ev->desc->codec_config.len);
	fprintf(stderr, "track %s codec=%.*s packaging=%d nal_length=%d\n",
		t->name, (int)ev->desc->codec.len,
		(const char *)ev->desc->codec.data, ev->desc->info.packaging,
		t->length_size);
}

static void report(const struct track_info *t, const moq_media_object_t *o,
		   const char *carriage, const struct ads_scte35_found *f)
{
	struct scte35_section sec;
	char json[2048];
	int ret = scte35_decode(f->section, f->len, &sec);

	if (ret != SCTE35_OK && ret != SCTE35_ERR_CRC) {
		printf("{\"track\":\"%s\",\"carriage\":\"%s\",\"error\":\"%s\"}\n",
		       t->name, carriage, scte35_err_str(ret));
		return;
	}
	scte35_to_json(&sec, json, sizeof(json));
	printf("{\"track\":\"%s\",\"carriage\":\"%s\",\"group\":%" PRIu64
	       ",\"object\":%" PRIu64 ",\"pts_us\":%" PRIu64 ",\"crc_ok\":%s",
	       t->name, carriage, o->group_id, o->object_id,
	       o->presentation_time_us, ret == SCTE35_OK ? "true" : "false");
	if (f->has_emsg_time)
		printf(",\"emsg\":{\"timescale\":%" PRIu32 ",\"pt\":%" PRIu64
		       ",\"duration\":%" PRIu32 ",\"id\":%" PRIu32 "}",
		       f->timescale, f->presentation_time, f->event_duration,
		       f->id);
	printf(",\"scte35\":%s}\n", json);
	fflush(stdout);
}

static void on_object(struct probe *p, const moq_media_object_t *o)
{
	struct track_info *t = find_track(p, o->track);
	struct ads_scte35_found f;

	if (!t)
		return;
	t->objects++;
	if (o->packaging == MOQ_MEDIA_PACKAGING_CMAF) {
		if (ads_scte35_find_emsg(o->fragment.data, o->fragment.len,
					  &f)) {
			t->cues++;
			report(t, o, "emsg", &f);
		}
	} else if (ads_scte35_find_sei(o->payload.data, o->payload.len,
					t->length_size, &f)) {
		t->cues++;
		report(t, o, "sei", &f);
	}
}

static void status(const struct probe *p)
{
	fprintf(stderr, "status:");
	for (size_t i = 0; i < p->ntracks; i++)
		fprintf(stderr, " %s=%" PRIu64 "obj/%" PRIu64 "cue",
			p->tracks[i].name, p->tracks[i].objects,
			p->tracks[i].cues);
	fprintf(stderr, "\n");
}

/* The objects of the event tracks, one per line. */
static void print_events(moq_media_receiver_t *rx)
{
	moq_media_event_object_t eo;

	while (moq_media_receiver_poll_event(rx, &eo, sizeof(eo)) == MOQ_OK) {
		fwrite(eo.payload.data, 1, eo.payload.len, stdout);
		putchar('\n');
		fflush(stdout);
		moq_media_event_object_cleanup(&eo);
	}
}

static int run(moq_media_receiver_t *rx, int quiet, const char *events)
{
	struct probe p = { .events = events };
	time_t last = time(NULL);

	while (!stop) {
		moq_media_track_event_t ev;
		moq_media_object_t obj;
		moq_result_t rc;

		while (moq_media_receiver_poll_track(rx, &ev, sizeof(ev)) ==
		       MOQ_OK)
			on_track_event(&p, rx, &ev);
		if (events)
			print_events(rx);
		rc = moq_media_receiver_poll_object(rx, &obj, sizeof(obj));
		if (rc == MOQ_OK) {
			on_object(&p, &obj);
			moq_media_object_cleanup(&obj);
		} else if (rc == MOQ_ERR_CLOSED) {
			fprintf(stderr, "session closed\n");
			return 1;
		} else if (rc == MOQ_DONE) {
			rc = moq_media_receiver_wait(rx, WAIT_US);
			if (rc == MOQ_ERR_CLOSED || rc == MOQ_ERR_INTERRUPTED)
				return 1;
		}
		if (!quiet && time(NULL) - last >= STATUS_EVERY_S) {
			status(&p);
			last = time(NULL);
		}
	}
	return 0;
}

int main(int argc, char **argv)
{
	moq_bytes_t parts[NS_PARTS_MAX];
	moq_endpoint_cfg_t ec;
	moq_media_receiver_cfg_t rc;
	moq_endpoint_t *ep = NULL;
	moq_media_receiver_t *rx = NULL;
	char ns[256];
	const char *events = NULL;
	int insecure = 0, quiet = 0, ret;

	if (argc < 3) {
		fprintf(stderr, "usage: %s URL NAMESPACE [--insecure] "
			"[--quiet] [--events TYPE]\n", argv[0]);
		return 2;
	}
	for (int i = 3; i < argc; i++) {
		if (!strcmp(argv[i], "--insecure"))
			insecure = 1;
		else if (!strcmp(argv[i], "--quiet"))
			quiet = 1;
		else if (!strcmp(argv[i], "--events") && i + 1 < argc)
			events = argv[++i];
	}
	snprintf(ns, sizeof(ns), "%s", argv[2]);
	signal(SIGINT, on_signal);
	signal(SIGTERM, on_signal);

	moq_endpoint_cfg_init_sized(&ec, sizeof(ec));
	ec.url = moq_bytes_cstr(argv[1]);
	ec.insecure_skip_verify = insecure;
	if (moq_endpoint_connect(&ec, &ep) != MOQ_OK) {
		fprintf(stderr, "connect failed\n");
		return 1;
	}

	moq_media_receiver_cfg_init_live(&rc);
	rc.endpoint = NULL;
	rc.namespace_.parts = parts;
	rc.namespace_.count = split_namespace(ns, parts, NS_PARTS_MAX);
	rc.auto_subscribe = events == NULL;
	if (moq_media_receiver_attach(ep, &rc, &rx) != MOQ_OK) {
		fprintf(stderr, "receiver attach failed\n");
		moq_endpoint_stop(ep);
		moq_endpoint_destroy(ep);
		return 1;
	}

	ret = run(rx, quiet, events);

	moq_media_receiver_destroy(rx);
	moq_endpoint_stop(ep);
	moq_endpoint_destroy(ep);
	return ret;
}
