/*
 * ad-origin -- publish the ads of an SGAI broadcast, each on its own
 * namespace, PREFIX/<name> (ad1.mp4 -> ads/ads/ad1). Two ways:
 *
 * --vod   Each ad is a VOD broadcast (isLive false, trackDuration, groups
 *         from 0, with an MSF media timeline): the whole ad is written at
 *         start and waits to be asked for. The origin then subscribes to
 *         its own ads through the relay, from group 0, so the relay caches
 *         every ad whole; a player fetches an ad from there (FETCH, a seek
 *         to 0 in moq-playa) whenever it needs it. TIMELINE_NS is not used.
 *
 * (live)  Each ad is a live broadcast, silent between plays. The origin
 *         subscribes to the ad creative signaling timeline of TIMELINE_NS;
 *         for every slot of every break that names one of its ads, it plays
 *         that ad in real time from the slot's start (on the live clock) for
 *         the slot's length. A player that subscribes shortly before
 *         gets it from its first frame, as a viewer of a live channel gets
 *         the next show. Timestamps are the wall clock (µs since the
 *         epoch), the capture time of a live LOC stream, so the ad and the
 *         live share one clock.
 *
 * usage: ad-origin URL TIMELINE_NS PREFIX AD.mp4 [AD.mp4...] [--vod]
 *        [--insecure]
 */
#include <moq/endpoint.h>
#include <moq/media_receiver.h>
#include <moq/media_sender.h>

#include "ad_media.h"
#include "ad_signal.h"

#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define NS_PARTS_MAX    16
#define MAX_ADS         8
#define MAX_PLAYS       8               /* scheduled plays of one ad */
#define AUDIO_GROUP_US  1000000
#define TICK_US         5000
#define LATE_US         50000           /* a frame this late still goes out */
#define VOD_QUEUE_OBJECTS 8192          /* a whole ad fits in the queue */
#define VOD_QUEUE_BYTES (64u << 20)
#define READY_WAIT_US   10000000
#define TIMELINE_GROUPS 64              /* media timeline records kept */

static volatile sig_atomic_t stop;

static void on_signal(int sig)
{
	(void)sig;
	stop = 1;
}

struct play {
	int64_t start_us;               /* wall clock of the ad's first frame */
	int64_t length_us;              /* the slot: the ad is cut there */
	int64_t break_ms;               /* the break it belongs to: its M */
};

struct origin {
	struct ad ad;
	char ns[256];                   /* PREFIX/name, as the records say */
	char ns_split[256];             /* the same, cut by split_namespace() */
	moq_bytes_t parts[NS_PARTS_MAX];
	size_t nparts;
	moq_endpoint_t *ep;
	moq_media_sender_t *tx;
	moq_media_track_t *track[2];
	bool vod;
	/* VOD: our own subscription through the relay, which fills its cache */
	moq_endpoint_t *warm_ep;
	moq_media_receiver_t *warm_rx;
	uint64_t warm_objects;
	bool cached;
	struct play plays[MAX_PLAYS];   /* by start time */
	size_t nplays;
	bool playing;                   /* plays[0] is on air */
	size_t next[2];                 /* next frame of the current play */
	int64_t audio_group;
};

struct server {
	struct origin origins[MAX_ADS];
	size_t n;
	moq_endpoint_t *ep_in;
	moq_media_receiver_t *rx;
	moq_media_track_t *timeline;
};

static int64_t now_us(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_REALTIME, &ts);
	return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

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

static moq_endpoint_t *connect_to(const char *url, bool insecure)
{
	moq_endpoint_cfg_t ec;
	moq_endpoint_t *ep = NULL;

	moq_endpoint_cfg_init_sized(&ec, sizeof(ec));
	ec.url = moq_bytes_cstr(url);
	ec.insecure_skip_verify = insecure;
	if (moq_endpoint_connect(&ec, &ep) != MOQ_OK)
		return NULL;
	return ep;
}

/* ---- publishing ---------------------------------------------------------- */

static void track_mode(moq_media_track_cfg_t *c, const struct ad *ad, bool vod)
{
	c->is_live = !vod;
	c->has_track_duration = vod;
	c->track_duration_ms = vod ? (uint64_t)ad->duration_us / 1000 : 0;
	/* A player seeks (FETCHes) only through a media timeline: one record
	 * per group, all of them in the latest timeline object. */
	c->emit_media_timeline = vod;
	c->media_timeline_history_groups = TIMELINE_GROUPS;
}

static int add_tracks(struct origin *o, bool vod)
{
	const struct ad *ad = &o->ad;
	moq_media_track_cfg_t c;
	char codec[32], channels[8];
	const uint8_t *avcc = ad->video_config;

	if (ad->video_config_len < 4) {
		fprintf(stderr, "%s: no avcC\n", ad->name);
		return -1;
	}
	snprintf(codec, sizeof(codec), "avc1.%02x%02x%02x", avcc[1], avcc[2],
		 avcc[3]);
	moq_media_track_cfg_init(&c);
	c.name = moq_bytes_cstr("video");
	c.media_type = MOQ_MEDIA_TYPE_VIDEO;
	c.codec = moq_bytes_cstr(codec);
	c.timescale = 1000000;
	c.packaging = MOQ_MEDIA_PACKAGING_RAW;
	c.init_data = (moq_bytes_t){ ad->video_config, ad->video_config_len };
	c.width = ad->width;
	c.height = ad->height;
	c.framerate_millis = ad->framerate_millis;
	c.bitrate = ad->video_bitrate ? ad->video_bitrate : 2500000;
	track_mode(&c, ad, vod);
	if (moq_media_sender_add_track(o->tx, &c, &o->track[AD_VIDEO]) != MOQ_OK)
		return -1;

	if (!ad->count[AD_AUDIO])
		return 0;
	snprintf(channels, sizeof(channels), "%u", ad->channels);
	moq_media_track_cfg_init(&c);
	c.name = moq_bytes_cstr("audio");
	c.media_type = MOQ_MEDIA_TYPE_AUDIO;
	c.codec = moq_bytes_cstr("mp4a.40.2");
	c.timescale = 1000000;
	c.packaging = MOQ_MEDIA_PACKAGING_RAW;
	c.init_data = (moq_bytes_t){ ad->audio_config, ad->audio_config_len };
	c.samplerate = ad->samplerate;
	c.channel_config = moq_bytes_cstr(channels);
	c.bitrate = ad->audio_bitrate ? ad->audio_bitrate : 128000;
	track_mode(&c, ad, vod);
	return moq_media_sender_add_track(o->tx, &c, &o->track[AD_AUDIO]) ==
	       MOQ_OK ? 0 : -1;
}

static int start_origin(struct origin *o, const char *url, const char *prefix,
			bool insecure, bool vod)
{
	moq_media_sender_cfg_t sc;

	o->vod = vod;
	snprintf(o->ns, sizeof(o->ns), "%s/%s", prefix, o->ad.name);
	snprintf(o->ns_split, sizeof(o->ns_split), "%s", o->ns);
	o->ep = connect_to(url, insecure);
	if (!o->ep) {
		fprintf(stderr, "%s: connect failed\n", o->ns);
		return -1;
	}
	if (vod) {
		/* Nothing may be dropped, and the whole ad is queued at once. */
		moq_media_sender_cfg_init_lossless_sized(&sc, sizeof(sc));
		sc.queue_max_objects = VOD_QUEUE_OBJECTS;
		sc.queue_max_bytes = VOD_QUEUE_BYTES;
		sc.pre_ready_max_objects = VOD_QUEUE_OBJECTS;
		sc.pre_ready_max_bytes = VOD_QUEUE_BYTES;
		/* A VOD track starts at group 0, where a player asks for it
		 * (AbsoluteStart {0,0}); on draft 22 the default base is the
		 * wall clock in ms, meant for a live publisher's restarts. */
		sc.has_initial_group_id = true;
		sc.initial_group_id = 0;
	} else {
		moq_media_sender_cfg_init_live_sized(&sc, sizeof(sc));
		sc.drop_without_demand = true;
	}
	sc.endpoint = NULL;
	o->nparts = split_namespace(o->ns_split, o->parts, NS_PARTS_MAX);
	sc.namespace_.parts = o->parts;
	sc.namespace_.count = o->nparts;
	/* Live: push, so the relay has it ready. VOD: wait to be asked, so
	 * the first subscription takes the whole ad from group 0. */
	sc.publish_tracks = !vod || getenv("AD_ORIGIN_PUSH") != NULL;
	if (moq_media_sender_attach(o->ep, &sc, &o->tx) != MOQ_OK ||
	    add_tracks(o, vod) < 0) {
		fprintf(stderr, "%s: sender setup failed\n", o->ns);
		return -1;
	}
	return 0;
}

static void write_frame(struct origin *o, int kind, const struct ad_frame *f,
			int64_t ts, bool starts_group)
{
	moq_media_send_object_t obj;
	moq_rcbuf_t *buf = NULL;
	moq_result_t rc;

	if (moq_rcbuf_create(moq_alloc_default(), f->data, f->len, &buf) !=
	    MOQ_OK)
		return;
	memset(&obj, 0, sizeof(obj));
	obj.struct_size = sizeof(obj);
	obj.payload = buf;
	obj.is_sync = f->key;
	obj.starts_group = starts_group;
	obj.presentation_time_us = (uint64_t)ts;
	obj.decode_time_us = (uint64_t)ts;
	/* Live: the wall clock is the capture time. VOD: the media time only. */
	obj.has_capture_time = !o->vod;
	obj.capture_time_us = o->vod ? 0 : (uint64_t)ts;
	rc = moq_media_sender_write(o->tx, o->track[kind], &obj);
	if (rc != MOQ_OK) {
		moq_rcbuf_decref(buf);
		if (rc != MOQ_ERR_WOULD_BLOCK)
			fprintf(stderr, "%s: write: %s\n", o->ns,
				moq_strerror(rc));
	}
}

/* VOD: the whole ad at once, timestamps from 0. The tracks stay open:
 * ending them ends the publication, and the relay then refuses new
 * subscribers instead of answering from its cache. */
static int publish_vod(struct origin *o)
{
	const struct ad *ad = &o->ad;
	int64_t waited = 0;

	while (!moq_media_sender_is_ready(o->tx) && waited < READY_WAIT_US &&
	       !stop) {
		struct timespec ts = { 0, 10000000 };

		nanosleep(&ts, NULL);
		waited += 10000;
	}
	if (!moq_media_sender_is_ready(o->tx)) {
		fprintf(stderr, "%s: not ready\n", o->ns);
		return -1;
	}
	o->audio_group = -1;
	for (;;) {
		size_t v = o->next[AD_VIDEO], a = o->next[AD_AUDIO];
		const struct ad_frame *f;
		bool starts;
		int k;

		if (v < ad->count[AD_VIDEO] &&
		    (a >= ad->count[AD_AUDIO] ||
		     ad->frames[AD_VIDEO][v].ts_us <=
		     ad->frames[AD_AUDIO][a].ts_us))
			k = AD_VIDEO;
		else if (a < ad->count[AD_AUDIO])
			k = AD_AUDIO;
		else
			break;
		f = &ad->frames[k][o->next[k]++];
		if (k == AD_VIDEO) {
			starts = f->key;
		} else {
			starts = f->ts_us / AUDIO_GROUP_US != o->audio_group;
			o->audio_group = f->ts_us / AUDIO_GROUP_US;
		}
		write_frame(o, k, f, f->ts_us, starts);
	}
	fprintf(stderr, "%s: VOD, %.3f s, %zu objects\n", o->ns,
		ad->duration_us / 1e6, ad->count[AD_VIDEO] + ad->count[AD_AUDIO]);
	return 0;
}

/* VOD: subscribe to our own ad through the relay, every track from group 0.
 * The relay takes the whole ad from us to answer it and keeps it in its
 * cache, where a player's FETCH finds it. The subscription stays, so the
 * relay keeps its upstream one. */
static int warm_relay(struct origin *o, const char *url, bool insecure)
{
	moq_media_receiver_cfg_t rcfg;

	o->warm_ep = connect_to(url, insecure);
	if (!o->warm_ep)
		return -1;
	moq_media_receiver_cfg_init_live(&rcfg);
	rcfg.endpoint = NULL;
	rcfg.namespace_.parts = o->parts;
	rcfg.namespace_.count = o->nparts;
	rcfg.auto_subscribe = false;
	/* The relay sends the whole ad at once: room for all of it. */
	rcfg.overflow.max_objects = VOD_QUEUE_OBJECTS;
	rcfg.overflow.max_bytes = VOD_QUEUE_BYTES;
	return moq_media_receiver_attach(o->warm_ep, &rcfg, &o->warm_rx) ==
	       MOQ_OK ? 0 : -1;
}

static void poll_warm(struct origin *o)
{
	const struct ad *ad = &o->ad;
	moq_media_track_event_t ev;
	moq_media_object_t obj;

	while (moq_media_receiver_poll_track(o->warm_rx, &ev, sizeof(ev)) ==
	       MOQ_OK) {
		moq_media_receiver_track_subscribe_cfg_t sc;
		moq_location_filter_cfg_t loc;

		if (ev.kind != MOQ_MEDIA_TRACK_ADDED || !ev.desc)
			continue;
		moq_media_receiver_track_subscribe_cfg_init_sized(&sc,
								  sizeof(sc));
		moq_location_filter_cfg_init(&loc);
		loc.kind = MOQ_LOCATION_FILTER_ABSOLUTE_START;
		sc.location = &loc;
		fprintf(stderr, "%s: caching %.*s in the relay: %s\n", o->ns,
			(int)ev.desc->name.len,
			(const char *)ev.desc->name.data,
			moq_strerror(moq_media_receiver_subscribe_track(
				o->warm_rx, ev.track, &sc)));
	}
	while (moq_media_receiver_poll_object(o->warm_rx, &obj, sizeof(obj)) ==
	       MOQ_OK) {
		o->warm_objects++;
		moq_media_object_cleanup(&obj);
	}
	if (!o->cached && o->warm_objects >=
	    ad->count[AD_VIDEO] + ad->count[AD_AUDIO]) {
		o->cached = true;
		fprintf(stderr, "%s: cached in the relay (%" PRIu64
			" objects)\n", o->ns, o->warm_objects);
	}
}

/* First video frame of the play to send at @now: the start, or for a play
 * already under way the next keyframe, so a group never starts mid-GOP. */
static void join_play(struct origin *o, const struct play *p, int64_t now)
{
	const struct ad *ad = &o->ad;
	size_t v = 0, a = 0;

	while (v < ad->count[AD_VIDEO] &&
	       (p->start_us + ad->frames[AD_VIDEO][v].ts_us < now - LATE_US ||
		!ad->frames[AD_VIDEO][v].key))
		v++;
	if (v < ad->count[AD_VIDEO])
		while (a < ad->count[AD_AUDIO] &&
		       ad->frames[AD_AUDIO][a].ts_us <
		       ad->frames[AD_VIDEO][v].ts_us)
			a++;
	o->next[AD_VIDEO] = v;
	o->next[AD_AUDIO] = a;
	o->audio_group = -1;
	o->playing = true;
	fprintf(stderr, "%s: break %" PRId64 ": on air at %.3f for %.3f s%s\n", o->ns,
		p->break_ms, p->start_us / 1e6, p->length_us / 1e6,
		v ? " (joined late)" : "");
}

static void end_play(struct origin *o)
{
	if (o->playing)
		fprintf(stderr, "%s: break %" PRId64 ": off air after %zu video "
			"frames\n", o->ns, o->plays[0].break_ms,
			o->next[AD_VIDEO]);
	memmove(&o->plays[0], &o->plays[1],
		(o->nplays - 1) * sizeof(o->plays[0]));
	o->nplays--;
	o->playing = false;
}

/* Send the frames of the current play that are due at @now. */
static void pump(struct origin *o, int64_t now)
{
	const struct ad *ad = &o->ad;
	const struct play *p;

	while (o->nplays && !o->playing) {
		p = &o->plays[0];
		if (now < p->start_us)
			return;
		if (now >= p->start_us + p->length_us) {
			end_play(o);    /* missed it altogether */
			continue;
		}
		join_play(o, p, now);
	}
	if (!o->playing)
		return;
	p = &o->plays[0];
	for (;;) {
		size_t v = o->next[AD_VIDEO], a = o->next[AD_AUDIO];
		const struct ad_frame *f;
		bool starts;
		int k;

		if (v < ad->count[AD_VIDEO] &&
		    (a >= ad->count[AD_AUDIO] ||
		     ad->frames[AD_VIDEO][v].ts_us <=
		     ad->frames[AD_AUDIO][a].ts_us))
			k = AD_VIDEO;
		else if (a < ad->count[AD_AUDIO])
			k = AD_AUDIO;
		else
			break;
		f = &ad->frames[k][o->next[k]];
		if (f->ts_us >= p->length_us)
			break;          /* the slot is over: cut here */
		if (p->start_us + f->ts_us > now)
			return;         /* not due yet */
		if (k == AD_VIDEO) {
			starts = f->key;
		} else {
			starts = f->ts_us / AUDIO_GROUP_US != o->audio_group;
			o->audio_group = f->ts_us / AUDIO_GROUP_US;
		}
		write_frame(o, k, f, p->start_us + f->ts_us, starts);
		o->next[k]++;
	}
	end_play(o);
}

/* ---- the ad creative signaling timeline -------------------------------- */

static void schedule(struct server *x, const char *ns, size_t ns_len,
		     int64_t start_us, int64_t length_us, int64_t break_ms)
{
	/* The timeline repeats each record until its break is over: a slot
	 * that already ended comes back too, and has nothing left to play. */
	if (start_us + length_us <= now_us())
		return;
	for (size_t i = 0; i < x->n; i++) {
		struct origin *o = &x->origins[i];
		size_t j, first;

		if (strlen(o->ns) != ns_len || memcmp(o->ns, ns, ns_len))
			continue;
		for (j = 0; j < o->nplays; j++)
			if (o->plays[j].break_ms == break_ms &&
			    o->plays[j].start_us == start_us)
				return;         /* a repeated record */
		if (o->nplays == MAX_PLAYS) {
			fprintf(stderr, "%s: too many plays queued\n", o->ns);
			return;
		}
		/* Keep the order by start; the play on air stays first. */
		first = o->playing ? 1 : 0;
		for (j = o->nplays; j > first &&
		     o->plays[j - 1].start_us > start_us; j--)
			o->plays[j] = o->plays[j - 1];
		o->plays[j] = (struct play){ start_us, length_us, break_ms };
		o->nplays++;
		fprintf(stderr, "%s: break %" PRId64 ": scheduled at %.3f (in %.1f s) "
			"for %.3f s\n", o->ns, break_ms, start_us / 1e6,
			(start_us - now_us()) / 1e6, length_us / 1e6);
		return;
	}
}

/* Past the colon of member @key, in @p..@end at any depth. */
static const char *find_key(const char *p, const char *end, const char *key)
{
	size_t n = strlen(key);

	for (; p + n + 3 <= end; p++)
		if (p[0] == '"' && !memcmp(p + 1, key, n) &&
		    p[n + 1] == '"' && p[n + 2] == ':')
			return p + n + 3;
	return NULL;
}

static bool read_number(const char *p, const char *end, const char *key,
			double *out)
{
	p = find_key(p, end, key);
	if (!p)
		return false;
	*out = strtod(p, NULL);
	return true;
}

/* The end of the object that starts at @p, past its brace; NULL when it
 * does not end before @end. */
static const char *object_end(const char *p, const char *end)
{
	bool quoted = false;
	int depth = 0;

	for (; p < end; p++) {
		if (quoted) {
			if (*p == '\\')
				p++;
			else if (*p == '"')
				quoted = false;
		} else if (*p == '"') {
			quoted = true;
		} else if (*p == '{') {
			depth++;
		} else if (*p == '}' && --depth == 0) {
			return p + 1;
		}
	}
	return NULL;
}

/* One slot: {...,"duration":10,...,"media":[{...,"uri":
 * "moqt://HOST/PATH#msf:ads-ads-ad2--catalog"}],...,"start":0,...}, in
 * seconds from the break start. */
static void on_slot(struct server *x, const char *slot, const char *end,
		    int64_t break_ms)
{
	const char *uri = find_key(slot, end, "uri"), *p, *p_end;
	double start, length;
	char ns[256];
	size_t n = 0;

	if (!uri || !(p = strstr(uri, "#msf:")) || p >= end ||
	    !(p_end = strstr(p, "--")) || p_end >= end ||
	    !read_number(slot, end, "start", &start) ||
	    !read_number(slot, end, "duration", &length))
		return;
	for (p += strlen("#msf:"); p < p_end && n < sizeof(ns); p++)
		ns[n++] = *p == '-' ? '/' : *p;
	schedule(x, ns, n,
		 break_ms * 1000 + (int64_t)(start * 1e6 + 0.5),
		 (int64_t)(length * 1e6 + 0.5), break_ms);
}

/*
 * An object of the ad-creative track: an array of records, each a break
 * (common/ad_signal.h). It is what our own server writes, in canonical
 * form: this looks for the members it needs, it is no JSON parser.
 * @json is NUL-terminated.
 */
static void on_records(struct server *x, const char *json, size_t len)
{
	const char *end = json + len, *r, *r_end;

	for (r = strchr(json, '{'); r; r = strchr(r_end, '{')) {
		const char *slot, *slot_end;
		double m;

		r_end = object_end(r, end);
		if (!r_end)
			return;
		slot = find_key(r, r_end, "slots");
		if (!slot || !read_number(r, r_end, "M", &m))
			continue;
		for (slot++; *slot == '{'; slot = slot_end + (*slot_end == ',')) {
			slot_end = object_end(slot, r_end);
			if (!slot_end)
				break;
			on_slot(x, slot, slot_end, (int64_t)m);
		}
	}
}

static bool bytes_is(moq_bytes_t b, const char *s)
{
	return b.len == strlen(s) && !memcmp(b.data, s, b.len);
}

static void poll_timeline(struct server *x)
{
	moq_media_track_event_t ev;
	moq_media_event_object_t eo;

	while (moq_media_receiver_poll_track(x->rx, &ev, sizeof(ev)) ==
	       MOQ_OK) {
		const moq_media_track_desc_t *d = ev.desc;

		if (ev.kind != MOQ_MEDIA_TRACK_ADDED || !d || x->timeline ||
		    !bytes_is(d->event_type, ADS_SIGNAL_EVENT_TYPE))
			continue;
		x->timeline = ev.track;
		fprintf(stderr, "ad creative signaling track %.*s: %s\n",
			(int)d->name.len, (const char *)d->name.data,
			moq_strerror(moq_media_receiver_subscribe_track(
				x->rx, ev.track, NULL)));
	}
	while (moq_media_receiver_poll_event(x->rx, &eo, sizeof(eo)) ==
	       MOQ_OK) {
		static char buf[1 << 17];

		if (eo.track == x->timeline && eo.payload.len < sizeof(buf)) {
			memcpy(buf, eo.payload.data, eo.payload.len);
			buf[eo.payload.len] = '\0';
			on_records(x, buf, eo.payload.len);
		}
		moq_media_event_object_cleanup(&eo);
	}
}

/* ---- main ---------------------------------------------------------------- */

static int run(struct server *x)
{
	while (!stop) {
		int64_t now = now_us();
		moq_result_t rc;

		poll_timeline(x);
		for (size_t i = 0; i < x->n; i++) {
			if (moq_media_sender_is_fatal(x->origins[i].tx)) {
				fprintf(stderr, "%s: session failed\n",
					x->origins[i].ns);
				return 1;
			}
			pump(&x->origins[i], now);
		}
		rc = moq_media_receiver_wait(x->rx, TICK_US);
		if (rc == MOQ_ERR_CLOSED) {
			fprintf(stderr, "timeline session closed\n");
			return 1;
		}
		if (rc == MOQ_ERR_INTERRUPTED)
			return 1;
	}
	return 0;
}

static void vod_stats(const struct server *x)
{
	for (size_t i = 0; i < x->n; i++) {
		moq_media_sender_stats_t st;

		if (moq_media_sender_get_stats(x->origins[i].tx, &st,
					       sizeof(st)) != MOQ_OK)
			continue;
		fprintf(stderr, "%s: objects written %" PRIu64 ", sent %"
			PRIu64 ", queued %" PRIu64 ", dropped %" PRIu64
			", back from the relay %" PRIu64 "\n",
			x->origins[i].ns, st.objects_written, st.objects_sent,
			st.objects_queued, st.objects_dropped,
			x->origins[i].warm_objects);
	}
}

/* VOD: fill the relay's cache, then stay up so it keeps the publications
 * (a FETCH of something it no longer has goes upstream). */
static int run_vod(struct server *x)
{
	int ticks = 0;

	while (!stop) {
		struct timespec ts = { 0, 20000000 };

		if (ticks++ % 500 == 250)
			vod_stats(x);
		for (size_t i = 0; i < x->n; i++) {
			struct origin *o = &x->origins[i];

			if (moq_media_sender_is_fatal(o->tx)) {
				fprintf(stderr, "%s: session failed\n", o->ns);
				return 1;
			}
			poll_warm(o);
		}
		nanosleep(&ts, NULL);
	}
	return 0;
}

int main(int argc, char **argv)
{
	static struct server x;
	moq_media_receiver_cfg_t rcfg;
	moq_bytes_t parts[NS_PARTS_MAX];
	char timeline_ns[256];
	bool insecure = false, vod = false;
	int ret = 1;

	if (argc < 5) {
		fprintf(stderr, "usage: %s URL TIMELINE_NS PREFIX AD.mp4 "
			"[AD.mp4...] [--vod] [--insecure]\n", argv[0]);
		return 2;
	}
	for (int i = 4; i < argc; i++) {
		if (!strcmp(argv[i], "--insecure"))
			insecure = true;
		else if (!strcmp(argv[i], "--vod"))
			vod = true;
		else if (x.n < MAX_ADS &&
			 ad_load(argv[i], &x.origins[x.n].ad) == 0)
			x.n++;
		else
			return 1;
	}
	signal(SIGINT, on_signal);
	signal(SIGTERM, on_signal);

	for (size_t i = 0; i < x.n; i++)
		if (start_origin(&x.origins[i], argv[1], argv[3], insecure,
				 vod) < 0 ||
		    (vod && publish_vod(&x.origins[i]) < 0))
			goto out;
	for (size_t i = 0; vod && i < x.n; i++)
		if (warm_relay(&x.origins[i], argv[1], insecure) < 0) {
			fprintf(stderr, "%s: relay subscription failed\n",
				x.origins[i].ns);
			goto out;
		}
	if (vod) {
		fprintf(stderr, "ad-origin: %zu VOD ads under %s\n", x.n,
			argv[3]);
		ret = run_vod(&x);
		goto out;
	}

	x.ep_in = connect_to(argv[1], insecure);
	if (!x.ep_in) {
		fprintf(stderr, "connect failed\n");
		goto out;
	}
	snprintf(timeline_ns, sizeof(timeline_ns), "%s", argv[2]);
	moq_media_receiver_cfg_init_live(&rcfg);
	rcfg.endpoint = NULL;
	rcfg.namespace_.parts = parts;
	rcfg.namespace_.count = split_namespace(timeline_ns, parts,
						NS_PARTS_MAX);
	rcfg.auto_subscribe = false;
	if (moq_media_receiver_attach(x.ep_in, &rcfg, &x.rx) != MOQ_OK) {
		fprintf(stderr, "receiver attach failed\n");
		goto out;
	}
	fprintf(stderr, "ad-origin: %zu ads under %s, breaks from %s\n", x.n,
		argv[3], argv[2]);
	ret = run(&x);
out:
	if (x.rx)
		moq_media_receiver_destroy(x.rx);
	if (x.ep_in) {
		moq_endpoint_stop(x.ep_in);
		moq_endpoint_destroy(x.ep_in);
	}
	for (size_t i = 0; i < x.n; i++) {
		struct origin *o = &x.origins[i];

		if (o->warm_rx)
			moq_media_receiver_destroy(o->warm_rx);
		if (o->warm_ep) {
			moq_endpoint_stop(o->warm_ep);
			moq_endpoint_destroy(o->warm_ep);
		}
		if (o->tx)
			moq_media_sender_destroy(o->tx);
		if (o->ep) {
			moq_endpoint_stop(o->ep);
			moq_endpoint_destroy(o->ep);
		}
		ad_free(&o->ad);
	}
	return ret;
}
