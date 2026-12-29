/*
 * ssai-server -- server-side ad insertion between two MOQ namespaces.
 *
 * Subscribes to a live broadcast, reads its SCTE-35 cues and republishes
 * the broadcast under another namespace, replacing the live video and audio
 * with pre-encoded ads (round robin) during each break. The player of the
 * output namespace plays a normal stream. With a signing key, that stream
 * also gets an "ad-creative" track: a signed record per break
 * (common/ad_signal.h) with the ads and the tracking requests the player
 * makes as they show.
 *
 * usage: ssai-server URL IN_NS OUT_NS AD.mp4 [AD.mp4...] [options]
 *   --insecure          skip TLS verification (local relay)
 *   --source S          where cues are read: track, sei, emsg or any
 *                       (default any)
 *   --monitor HOST:PORT send each state change as a JSON datagram (UDP) to
 *                       a monitoring endpoint (default none)
 *   --sign-key KEY.pem  publish the "ad-creative" track, signed with this
 *                       Ed25519 private key. With:
 *     --kid ID            the key's name in the player's key set
 *     --beacons URL       where the tracking requests go (https)
 *     --click-through URL the page that a click on an ad opens (https)
 *   --sgai PREFIX       server-guided insertion: the live goes out untouched,
 *                       and the records also say where the ads are: the
 *                       broadcasts PREFIX/<name>. Needs --sign-key and:
 *     --ads-relay URL     the relay of the ads, as players reach it (moqt)
 *
 * Cue sources:
 *   track  the SCTE-35 event timeline (eventType urn:scte:scte35:2022:bin):
 *          each record gives the splice point ("M", ms on the media clock);
 *   sei    a SCTE-35 section in an H.264 SEI: the splice point is the frame
 *          that carries it (the SEI has no timing of its own);
 *   emsg   a SCTE-35 emsg box (urn:scte:scte35:2013:bin) ahead of a CMAF
 *          chunk: the splice point is its presentation_time.
 *
 * The output is always LOC and carries no SCTE-35: the SEI is removed from
 * the live frames, and CMAF input is unpacked into its samples (the emsg
 * stays behind). The player of the output gets plain video and audio.
 *
 * Splicing works on whole groups: the switch to the ads happens on the
 * first live keyframe at or after the splice point, and the return on the
 * first live keyframe at or after the break end. Ads must be encoded with
 * the live profile (same codec, size, rate and AAC config); the server only
 * rewrites their timestamps onto the live clock. The live feed paces the
 * ads: each live frame releases the ad frames due up to its timestamp. The
 * records announce the keyframes where the cuts should fall, from the
 * spacing of the ones before.
 *
 * The output catalog holds the media tracks, and ad-creative if it is on: no
 * SCTE-35, no state. The server reports its state (scheduled, ad N, back to
 * live) out of band, as JSON over UDP (--monitor), for the demo page.
 */
#include <moq/endpoint.h>
#include <moq/media_receiver.h>
#include <moq/media_sender.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <scte35/scte35.h>

#include "ad_media.h"
#include "ad_signal.h"
#include "record_sig.h"
#include "scte35_inband.h"

#include <inttypes.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define NS_PARTS_MAX     16
#define MAX_TRACKS       8
#define MAX_ADS          8
#define WAIT_US          100000
#define INPUT_IDLE_MS    5000         /* no input this long: the publisher is gone */
#define AUDIO_GROUP_US   1000000      /* ad audio: one group per second */
#define DEFAULT_BREAK_US 30000000     /* break with no duration and no IN */
#define SLOT_TOLERANCE_US 20000       /* clock rounding at the break end */
/* LOC timestamps are the publisher's wall clock when it wrote each frame,
 * a few ms off the media timeline: the keyframe on the splice point or the
 * break end can come out just before it. Keyframes are a GOP (1 s) apart,
 * so this margin cannot pick the wrong one. */
#define KEYFRAME_TOLERANCE_US 200000
#define ON_KEYFRAME_US   100000       /* an expected keyframe this near is on the point */
#define CLOCK_SETTLE_US  1500000      /* CMAF input: clock anchoring window */
#define SCTE35_EVENT_TYPE "urn:scte:scte35:2022:bin"
#define SIGNAL_RECORDS   4            /* breaks on the ad-creative track */
#define SIGNAL_KEEP_US   10000000     /* a record stays this long after its break */
#define SIGNAL_REPEAT_MS 1000
#define SIGNAL_OFF_US    40000        /* a record this far off is corrected: a frame */

static volatile sig_atomic_t stop;

static void on_signal(int sig)
{
	(void)sig;
	stop = 1;
}

/* ---- server state ------------------------------------------------------- */

enum brk_state { BRK_IDLE, BRK_PENDING, BRK_ACTIVE };

struct track {
	moq_media_track_t *in;
	moq_media_track_t *out;
	int kind;                       /* 0 video, 1 audio */
	char name[64];
	int length_size;
	uint32_t timescale;             /* CMAF input: the track's timescale */
	bool has_in_group;
	uint64_t in_group;
	bool has_out_ts;
	int64_t out_ts;                 /* last timestamp written */
	bool in_ad;
	bool returned;                  /* back to live in this break */
	size_t slot;                    /* ad slot of the cursor */
	size_t frame;                   /* frame of that slot */
	int64_t audio_group_start;
	uint64_t objects_in, objects_live, objects_ad;
	/* CMAF input: each track's tfdt starts at its own zero, so each track
	 * maps its media clock to wall-clock time with its own offset. */
	bool has_clock;
	int64_t clock_offset_us;
	int64_t clock_settle_until;     /* wall µs: offset still settling */
	bool clock_logged;
};

struct brk {
	enum brk_state state;
	uint32_t event_id;
	const char *source;
	int64_t splice_us;              /* requested splice point */
	int64_t start_us;               /* first ad frame (video keyframe) */
	int64_t end_us;                 /* requested end */
	int64_t return_us;              /* first live keyframe after it */
	unsigned first_ad;              /* round robin position */
	size_t announced_slot;          /* slots reported on the status track */
	/* What the ad-creative track says of this break (no slots: nothing). */
	struct ads_pod pod;
	int64_t said_start_us, said_end_us;
	int64_t aired_us;               /* events reported up to here, in the pod */
};

struct server {
	struct ad ads[MAX_ADS];
	unsigned nads;
	unsigned next_ad;
	struct track tracks[MAX_TRACKS];
	size_t ntracks;
	moq_media_track_t *scte35_in;
	int monitor_fd;                 /* UDP socket, -1 when none */
	const char *in_name, *out_name; /* namespaces, for the monitor */
	struct sockaddr_in monitor;
	moq_media_receiver_t *rx;
	moq_media_sender_t *tx;
	bool use_track, use_sei, use_emsg;
	/* SGAI: the live goes out untouched and the player plays the ads. */
	bool sgai;
	/* Each break is announced on an ad creative signaling timeline. */
	bool signals;
	struct ads_signal_cfg signal;
	struct ads_signer *signer;      /* owned */
	moq_media_track_t *creatives;
	bool has_sgai_last;
	uint32_t sgai_last_id;          /* the cue repeats: announce it once */
	/* The breaks a player can still need, oldest first. Every object of the
	 * track holds them all (4.1 of the draft) and it repeats each second: a
	 * player that subscribes gets what is written from then on. */
	struct signal_record {
		int64_t splice_us;
		int64_t keep_until_us;
		size_t len;
		char json[ADS_RECORD_MAX];
	} records[SIGNAL_RECORDS];
	size_t nrecords;
	int64_t published_ms;
	uint64_t sei_stripped;
	bool catalog_ready;
	bool input_ended;
	int64_t last_input_ms;
	struct brk brk;
	uint64_t cues, breaks, stale;
	/* Cues that arrive before the first live frame (a track's history at
	 * subscribe time) wait for it: only then is it known which are over. */
	bool have_live;
	int64_t live_us;                /* latest live video timestamp */
	/* The live keyframes, to know ahead where a cut will fall: the first
	 * and the last of a run with an even spacing. */
	int64_t first_key_us, key_us, gop_us;
	int64_t nkeys;
	struct early_cue {
		uint8_t sec[ADS_SCTE35_MAX];
		size_t len;
		int64_t splice_us;
		const char *source;
	} early[16];
	size_t nearly;
};

static struct track *find_track(struct server *x, moq_media_track_t *h)
{
	for (size_t i = 0; i < x->ntracks; i++)
		if (x->tracks[i].in == h)
			return &x->tracks[i];
	return NULL;
}

static struct track *video_track(struct server *x)
{
	for (size_t i = 0; i < x->ntracks; i++)
		if (x->tracks[i].kind == 0)
			return &x->tracks[i];
	return NULL;
}

static const struct ad *slot_ad(const struct server *x, size_t slot)
{
	return &x->ads[(x->brk.first_ad + slot) % x->nads];
}

/* Start of ad slot @slot on the live clock. */
static int64_t slot_start(const struct server *x, size_t slot)
{
	int64_t t = x->brk.start_us;

	for (size_t i = 0; i < slot; i++)
		t += slot_ad(x, i)->duration_us;
	return t;
}

static double ms(int64_t us)
{
	return us / 1000.0;
}

/* ---- monitoring ------------------------------------------------------------ */

static int64_t now_ms(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_REALTIME, &ts);
	return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int open_monitor(struct server *x, const char *hostport)
{
	char host[64];
	const char *colon = strrchr(hostport, ':');

	if (!colon || (size_t)(colon - hostport) >= sizeof(host))
		return -1;
	memcpy(host, hostport, colon - hostport);
	host[colon - hostport] = '\0';
	memset(&x->monitor, 0, sizeof(x->monitor));
	x->monitor.sin_family = AF_INET;
	x->monitor.sin_port = htons((uint16_t)atoi(colon + 1));
	if (inet_pton(AF_INET, host, &x->monitor.sin_addr) != 1)
		return -1;
	x->monitor_fd = socket(AF_INET, SOCK_DGRAM, 0);
	return x->monitor_fd < 0 ? -1 : 0;
}

static void status(struct server *x, int64_t at_us, const char *fmt, ...)
	__attribute__((format(printf, 3, 4)));

static void status(struct server *x, int64_t at_us, const char *fmt, ...)
{
	char data[1024], rec[1400];
	va_list ap;
	int n;

	va_start(ap, fmt);
	vsnprintf(data, sizeof(data), fmt, ap);
	va_end(ap);
	n = snprintf(rec, sizeof(rec), "{\"in\":\"%s\",\"out\":\"%s\","
		     "\"at_ms\":%" PRId64 ",\"now_ms\":%" PRId64 ",\"data\":%s}",
		     x->in_name, x->out_name, at_us / 1000, now_ms(), data);
	printf("%s\n", rec);
	fflush(stdout);
	if (x->monitor_fd >= 0 && n > 0 && (size_t)n < sizeof(rec))
		sendto(x->monitor_fd, rec, (size_t)n, 0,
		       (const struct sockaddr *)&x->monitor, sizeof(x->monitor));
}

/* ---- ad creative signaling ------------------------------------------------ */

/* One object of the ad-creative track: the array of every record held. */
static moq_result_t signal_publish(struct server *x)
{
	static char array[SIGNAL_RECORDS * (ADS_RECORD_MAX + 1) + 2];
	size_t n = 0;

	if (!x->creatives)
		return MOQ_ERR_WRONG_STATE;
	array[n++] = '[';
	for (size_t i = 0; i < x->nrecords; i++) {
		if (i)
			array[n++] = ',';
		memcpy(array + n, x->records[i].json, x->records[i].len);
		n += x->records[i].len;
	}
	array[n++] = ']';
	x->published_ms = now_ms();
	return moq_media_sender_write_event(x->tx, x->creatives,
					    (const uint8_t *)array, n);
}

static void signal_drop(struct server *x, size_t i)
{
	x->nrecords--;
	memmove(&x->records[i], &x->records[i + 1],
		(x->nrecords - i) * sizeof(x->records[0]));
}

/* Once a second: the records again, for late joiners. When the last one
 * goes, an empty array says so. */
static void signal_repeat(struct server *x)
{
	if (!x->nrecords || now_ms() - x->published_ms < SIGNAL_REPEAT_MS)
		return;
	while (x->nrecords && x->records[0].keep_until_us <= x->live_us)
		signal_drop(x, 0);
	signal_publish(x);
}

/*
 * The ads of a break: one after the other, round robin from @first. The
 * first one starts @at after the splice point, and the last one is cut at the
 * break end. In SSAI the return is on a live keyframe near that end: an ad
 * that ends that near is whole, and the pod ends with it. No ad starts from
 * @last on: the one on air holds its last frame until the return.
 */
static void fill_pod(const struct server *x, struct ads_pod *pod,
		     unsigned first, int64_t at, int64_t last)
{
	int64_t margin = x->sgai ? 0 : KEYFRAME_TOLERANCE_US;
	/* A correction adds no slots: they would have no capability. */
	size_t max = pod->nslots ? pod->nslots : ADS_POD_SLOTS;

	pod->nslots = 0;
	while (pod->duration_us - at > margin && pod->nslots < max &&
	       (!pod->nslots || at < last)) {
		const struct ad *ad = &x->ads[(first + pod->nslots) % x->nads];
		struct ads_slot *s = &pod->slots[pod->nslots++];

		s->ad = ad->name;
		s->start_us = at > 0 ? at : 0;
		s->creative_us = ad->duration_us;
		s->duration_us = ad->duration_us;
		if (at + s->duration_us > pod->duration_us + margin)
			s->duration_us = pod->duration_us - at;
		at += s->duration_us;
	}
	if (llabs(pod->duration_us - at) <= margin)
		pod->duration_us = at;
}

/* Sign the record of @pod and publish it, in place of the one with the same
 * splice point if there is one: the latest record of a break is the good one. */
static int signal_put(struct server *x, uint32_t id, const struct ads_pod *pod)
{
	static struct signal_record next;
	moq_result_t rc;
	size_t i = 0;

	next.splice_us = pod->splice_us;
	next.keep_until_us = pod->splice_us + pod->duration_us + SIGNAL_KEEP_US;
	next.len = ads_pod_record(pod, &x->signal, now_ms() / 1000, next.json,
				  sizeof(next.json));
	if (!next.len) {
		fprintf(stderr, "break %u: no record: too long, or the "
			"signature failed\n", id);
		return -1;
	}
	while (i < x->nrecords && x->records[i].splice_us != pod->splice_us)
		i++;
	if (i == SIGNAL_RECORDS) {
		signal_drop(x, 0);
		i--;
	}
	if (i == x->nrecords)
		x->nrecords++;
	x->records[i] = next;
	rc = signal_publish(x);
	fprintf(stderr, "break %u: on the " ADS_SIGNAL_TRACK " track, %.1f s "
		"ahead: %s%s%s\n", id, ms(pod->splice_us - x->live_us) / 1000,
		next.json, rc == MOQ_OK ? "" : " -- not queued: ",
		rc == MOQ_OK ? "" : moq_strerror(rc));
	return 0;
}

/* Tell the monitor about the record. The tracking endpoint takes from here
 * which capabilities exist, and what each one stands for. */
static void signal_report(struct server *x, uint32_t id, const char *state,
			  const struct ads_pod *pod)
{
	char caps[ADS_POD_SLOTS * 80];
	size_t n = 0;

	caps[0] = '\0';
	for (size_t i = 0; i < pod->nslots && n < sizeof(caps); i++)
		n += (size_t)snprintf(caps + n, sizeof(caps) - n,
				      ",\"%s\":\"%s\"",
				      pod->slots[i].cap.hex, pod->slots[i].ad);
	status(x, pod->splice_us, "{\"state\":\"%s\",\"event_id\":%u,"
	       "\"splice_ms\":%.0f,\"duration_ms\":%.0f,"
	       "\"source\":\"" ADS_SIGNAL_TRACK "\","
	       "\"capabilities\":{\"%s\":\"pod\"%s}}", state, id,
	       ms(pod->splice_us), ms(pod->duration_us), pod->cap.hex, caps);
}

/*
 * SGAI: announce a break. The record says when it starts (the splice point,
 * on the live clock), which ads fill it, where they are and the tracking
 * requests of each.
 */
static void sgai_announce(struct server *x, uint32_t id, int64_t splice_us,
			  int64_t end_us)
{
	struct ads_pod pod = {
		.splice_us = splice_us,
		.duration_us = end_us - splice_us,
	};

	if (x->has_sgai_last && x->sgai_last_id == id)
		return;
	fill_pod(x, &pod, x->next_ad, 0, pod.duration_us);
	x->next_ad = (x->next_ad + 1) % x->nads;
	if (ads_pod_new_capabilities(&pod) < 0 || signal_put(x, id, &pod) < 0)
		return;
	x->has_sgai_last = true;
	x->sgai_last_id = id;
	x->breaks++;
	signal_report(x, id, "scheduled", &pod);
}

/* Follow the spacing of the live keyframes. The timestamps are off by some
 * ms each: over a run of them that evens out. */
static void note_key(struct server *x, int64_t ts)
{
	if (x->nkeys > 1 &&
	    llabs(ts - x->key_us - x->gop_us) > KEYFRAME_TOLERANCE_US) {
		x->first_key_us = x->key_us;
		x->nkeys = 1;
	}
	if (!x->nkeys)
		x->first_key_us = ts;
	x->key_us = ts;
	x->nkeys++;
	if (x->nkeys > 1)
		x->gop_us = (ts - x->first_key_us) / (x->nkeys - 1);
}

/*
 * Where a cut asked for at @at will fall: on the first live keyframe that
 * comes from there on (see on_live_frame). A player is a fraction of a second
 * behind this server, so it has to be right the first time: a correction at
 * the cut gets there after the event it corrects.
 */
static int64_t next_cut(const struct server *x, int64_t at)
{
	int64_t from = at - KEYFRAME_TOLERANCE_US;
	int64_t n = 1, cut;

	if (x->nkeys < 2 || x->gop_us <= 0)
		return at;
	if (from > x->key_us + x->gop_us)
		n = (from - x->key_us + x->gop_us - 1) / x->gop_us;
	cut = x->key_us + n * x->gop_us;
	/* There is a keyframe on the point: its own time is the exact one. */
	return llabs(cut - at) <= ON_KEYFRAME_US ? at : cut;
}

/*
 * SSAI: say that the ads of the break run from @start_us to @end_us. The
 * first time, ahead of the break, both are where the cuts should fall. It is
 * called again with the real ones, and corrects the record when it was off.
 * The start said first is the record's splice point for good: it is what
 * tells a correction from another break.
 */
static void ssai_signal(struct server *x, int64_t start_us, int64_t end_us)
{
	struct brk *b = &x->brk;
	bool first = b->pod.nslots == 0;

	if (!x->signals || (!first &&
	    llabs(start_us - b->said_start_us) <= SIGNAL_OFF_US &&
	    llabs(end_us - b->said_end_us) <= SIGNAL_OFF_US))
		return;
	if (first)
		b->pod.splice_us = start_us;
	b->pod.duration_us = end_us - b->pod.splice_us;
	fill_pod(x, &b->pod, b->first_ad, start_us - b->pod.splice_us,
		 b->end_us - SLOT_TOLERANCE_US - b->pod.splice_us);
	if (!b->pod.nslots)
		return;
	if (first && ads_pod_new_capabilities(&b->pod) < 0) {
		b->pod.nslots = 0;
		return;
	}
	b->said_start_us = start_us;
	b->said_end_us = end_us;
	if (signal_put(x, b->event_id, &b->pod) < 0) {
		if (first)
			b->pod.nslots = 0;
		return;
	}
	if (first)
		signal_report(x, b->event_id, "signaled", &b->pod);
}

/* SSAI: the break will not happen. Its record goes, before any player
 * reports ads that never showed. */
static void ssai_withdraw(struct server *x)
{
	for (size_t i = 0; i < x->nrecords; i++) {
		if (!x->brk.pod.nslots ||
		    x->records[i].splice_us != x->brk.pod.splice_us)
			continue;
		signal_drop(x, i);
		signal_publish(x);
		return;
	}
}

static void report_aired(void *arg, const struct ads_capability *cap,
			 const char *type)
{
	struct server *x = arg;

	status(x, x->live_us, "{\"state\":\"aired\",\"capability\":\"%s\","
	       "\"event\":\"%s\"}", cap->hex, type);
}

/* SSAI: this server plays the ads, so it reports them too, as they leave it
 * and whoever is watching. The tracking endpoint counts these apart. */
static void ssai_aired(struct server *x, int64_t ts)
{
	struct brk *b = &x->brk;
	int64_t at = ts - b->pod.splice_us;

	if (!b->pod.nslots || at <= b->aired_us)
		return;
	ads_pod_events(&b->pod, b->aired_us, at, report_aired, x);
	b->aired_us = at;
}

/* ---- output -------------------------------------------------------------- */

static void write_frame(struct server *x, struct track *t, const uint8_t *data,
			size_t len, int64_t ts, bool key, bool starts_group,
			bool is_ad)
{
	moq_media_send_object_t o;
	moq_rcbuf_t *buf = NULL;
	moq_result_t rc;

	if (!t->out || (t->has_out_ts && ts <= t->out_ts))
		return;
	if (moq_rcbuf_create(moq_alloc_default(), data, len, &buf) != MOQ_OK)
		return;
	memset(&o, 0, sizeof(o));
	o.struct_size = sizeof(o);
	o.payload = buf;
	o.is_sync = key;
	o.starts_group = starts_group;
	o.presentation_time_us = (uint64_t)ts;
	o.decode_time_us = (uint64_t)ts;
	o.has_capture_time = true;
	o.capture_time_us = (uint64_t)ts;
	rc = moq_media_sender_write(x->tx, t->out, &o);
	if (rc != MOQ_OK) {
		moq_rcbuf_decref(buf);
		if (rc != MOQ_ERR_WOULD_BLOCK)
			fprintf(stderr, "write %s: %s\n", t->name,
				moq_strerror(rc));
		return;
	}
	t->has_out_ts = true;
	t->out_ts = ts;
	if (is_ad)
		t->objects_ad++;
	else
		t->objects_live++;
}

/*
 * Write the ad frames of @t due up to @until (inclusive when @inclusive).
 * Slots follow each other: when an ad ends the next one in the round robin
 * starts, so a break longer than the ads keeps filling.
 */
static void emit_ads(struct server *x, struct track *t, int64_t until,
		     bool inclusive)
{
	for (;;) {
		const struct ad *ad = slot_ad(x, t->slot);
		int64_t base = slot_start(x, t->slot);
		const struct ad_frame *f;
		int64_t ts;
		bool group;

		if (t->frame >= ad->count[t->kind]) {
			t->slot++;
			t->frame = 0;
			continue;
		}
		/* No new ad at or after the break end: the few frames left
		 * until the live keyframe stay on the last ad frame. */
		if (t->frame == 0 && t->slot > 0 &&
		    base >= x->brk.end_us - SLOT_TOLERANCE_US)
			return;
		f = &ad->frames[t->kind][t->frame];
		ts = base + f->ts_us;
		if (ts > until || (!inclusive && ts == until))
			return;
		if (t->kind == 0) {
			group = f->key;
			if (group && t->frame == 0 &&
			    t->slot >= x->brk.announced_slot) {
				x->brk.announced_slot = t->slot + 1;
				status(x, ts, "{\"state\":\"ad\",\"event_id\":%u,"
				       "\"ad\":\"%s\",\"slot\":%zu,"
				       "\"ad_ms\":%.0f,\"break_end_ms\":%.0f,"
				       "\"source\":\"%s\"}",
				       x->brk.event_id, ad->name, t->slot,
				       ms(ad->duration_us), ms(x->brk.end_us),
				       x->brk.source);
			}
		} else {
			group = t->frame == 0 || !t->in_ad ||
				ts - t->audio_group_start >= AUDIO_GROUP_US;
			if (group)
				t->audio_group_start = ts;
		}
		write_frame(x, t, f->data, f->len, ts, f->key, group, true);
		t->in_ad = true;
		t->frame++;
	}
}

static void break_done(struct server *x)
{
	for (size_t i = 0; i < x->ntracks; i++)
		if (!x->tracks[i].returned)
			return;
	x->brk.state = BRK_IDLE;
}

/* One live object of a media track, with its timestamp on the live clock. */
static void on_live_frame(struct server *x, struct track *t,
			  const uint8_t *data, size_t len, bool key,
			  uint64_t group, int64_t ts)
{
	bool new_group = !t->has_in_group || group != t->in_group;
	struct brk *b = &x->brk;

	t->has_in_group = true;
	t->in_group = group;
	if (t->kind == 0 && key)
		note_key(x, ts);

	if (t->kind == 0 && b->state == BRK_PENDING && key &&
	    ts >= b->splice_us - KEYFRAME_TOLERANCE_US) {
		/* Cut on this live group: the ads take its place. */
		b->state = BRK_ACTIVE;
		b->start_us = ts;
		if (b->end_us <= ts)
			b->end_us = ts + DEFAULT_BREAK_US;
		b->return_us = 0;
		b->announced_slot = 0;
		for (size_t i = 0; i < x->ntracks; i++) {
			x->tracks[i].slot = 0;
			x->tracks[i].frame = 0;
			x->tracks[i].in_ad = false;
			x->tracks[i].returned = false;
		}
		x->breaks++;
		fprintf(stderr, "break %u: ads from %.3f (%.0f ms after the "
			"splice point) to about %.3f\n", b->event_id,
			ms(ts) / 1000, ms(ts - b->splice_us), ms(b->end_us) / 1000);
		ssai_signal(x, ts, next_cut(x, b->end_us));
	}

	if (b->state == BRK_ACTIVE && !t->returned) {
		if (t->kind == 0 && key &&
		    ts >= b->end_us - KEYFRAME_TOLERANCE_US) {
			/* Back to live on this group. */
			emit_ads(x, t, ts, false);
			t->returned = true;
			b->return_us = ts;
			status(x, ts, "{\"state\":\"live\",\"event_id\":%u,"
			       "\"ads_ms\":%.0f,\"source\":\"%s\"}",
			       b->event_id, ms(ts - b->start_us), b->source);
			fprintf(stderr, "break %u: back to live at %.3f after "
				"%.3f s of ads\n", b->event_id, ms(ts) / 1000,
				ms(ts - b->start_us) / 1000);
			ssai_signal(x, b->start_us, ts);
			/* The pod may end with its last ad, just past this. */
			ssai_aired(x, ts + KEYFRAME_TOLERANCE_US);
		} else if (t->kind == 1 && b->return_us && ts >= b->return_us) {
			emit_ads(x, t, b->return_us, false);
			t->returned = true;
		} else if (ts >= b->start_us) {
			int64_t until = ts;

			if (t->kind == 1 && b->return_us && b->return_us < until)
				until = b->return_us;
			emit_ads(x, t, until, true);
			if (t->kind == 0)
				ssai_aired(x, ts);
			return;         /* the live frame is replaced */
		}
		if (t->returned) {
			/* The live frame that ends the break opens a group. */
			write_frame(x, t, data, len, ts, key, true, false);
			t->in_ad = false;
			break_done(x);
			return;
		}
	}
	write_frame(x, t, data, len, ts, key, new_group, false);
}

/* ---- cues ---------------------------------------------------------------- */

static void on_cue_now(struct server *x, const uint8_t *sec, size_t len,
		       int64_t splice_us, const char *source)
{
	struct scte35_section s;
	struct brk *b = &x->brk;
	uint64_t ticks = 0;
	int ret = scte35_decode(sec, len, &s);

	if (ret != SCTE35_OK && ret != SCTE35_ERR_CRC) {
		fprintf(stderr, "cue (%s): %s\n", source, scte35_err_str(ret));
		return;
	}
	x->cues++;
	{
		char b64[ADS_SCTE35_MAX * 4 / 3 + 8];

		if (scte35_base64_encode(sec, len, b64, sizeof(b64)) != 0)
			b64[0] = '\0';
		status(x, splice_us, "{\"state\":\"cue\",\"source\":\"%s\","
		       "\"kind\":\"%s\",\"splice_ms\":%.0f,"
		       "\"live_ms\":%.0f,\"scte35\":\"%s\"}", source,
		       scte35_is_break_start(&s) ? "out" :
		       scte35_is_break_end(&s) ? "in" : "other",
		       ms(splice_us), ms(x->live_us), b64);
	}
	if (scte35_is_break_start(&s)) {
		scte35_break_duration(&s, &ticks);
		if (splice_us + (int64_t)(ticks ? ticks * 100 / 9
						: DEFAULT_BREAK_US) <= x->live_us) {
			x->stale++;     /* that break is already over */
			return;
		}
		if (x->sgai) {
			uint32_t id = s.command_type == SCTE35_CMD_SPLICE_INSERT
				      ? s.insert.event_id
				      : s.seg_count ? s.seg[0].event_id : 0;

			sgai_announce(x, id, splice_us, splice_us +
				      (int64_t)(ticks ? ticks * 100 / 9
						      : DEFAULT_BREAK_US));
			return;
		}
		if (b->state != BRK_IDLE) {
			fprintf(stderr, "cue (%s): break start while a break "
				"is on, ignored\n", source);
			return;
		}
		memset(b, 0, sizeof(*b));
		b->state = BRK_PENDING;
		b->event_id = s.command_type == SCTE35_CMD_SPLICE_INSERT
			      ? s.insert.event_id
			      : s.seg_count ? s.seg[0].event_id : 0;
		b->source = source;
		b->splice_us = splice_us;
		b->end_us = ticks ? splice_us + (int64_t)(ticks * 100 / 9)
				  : splice_us + DEFAULT_BREAK_US;
		b->first_ad = x->next_ad;
		b->aired_us = -1;
		x->next_ad = (x->next_ad + 1) % x->nads;
		status(x, splice_us, "{\"state\":\"scheduled\",\"event_id\":%u,"
		       "\"splice_ms\":%.0f,\"duration_ms\":%.0f,"
		       "\"source\":\"%s\"}", b->event_id, ms(splice_us),
		       ms(b->end_us - splice_us), source);
		/* Past its splice point the break starts on the next keyframe:
		 * the record waits to know which. */
		if (splice_us >= x->live_us)
			ssai_signal(x, next_cut(x, splice_us),
				    next_cut(x, b->end_us));
	} else if (scte35_is_break_end(&s)) {
		if (b->state == BRK_PENDING && splice_us >= b->splice_us) {
			b->state = BRK_IDLE;
			ssai_withdraw(x);
			status(x, splice_us, "{\"state\":\"cancelled\","
			       "\"event_id\":%u,\"source\":\"%s\"}",
			       b->event_id, source);
		} else if (b->state == BRK_ACTIVE && splice_us < b->end_us) {
			b->end_us = splice_us;
			fprintf(stderr, "cue (%s): break %u ends early at "
				"%.3f\n", source, b->event_id,
				ms(splice_us) / 1000);
			ssai_signal(x, b->start_us, next_cut(x, b->end_us));
		}
	}
}

static void on_cue(struct server *x, const uint8_t *sec, size_t len,
		   int64_t splice_us, const char *source)
{
	struct early_cue *e;

	if (x->have_live) {
		on_cue_now(x, sec, len, splice_us, source);
		return;
	}
	if (x->nearly == sizeof(x->early) / sizeof(x->early[0])) {
		memmove(&x->early[0], &x->early[1],
			sizeof(x->early) - sizeof(x->early[0]));
		x->nearly--;
		x->stale++;
	}
	e = &x->early[x->nearly++];
	memcpy(e->sec, sec, len < sizeof(e->sec) ? len : sizeof(e->sec));
	e->len = len < sizeof(e->sec) ? len : sizeof(e->sec);
	e->splice_us = splice_us;
	e->source = source;
}

/* Records of the SCTE-35 track: [{"M":ms,"data":{"scte35_payload":"..."}}]
 * (or "m" on an MSF-01 catalog). */
static void on_track_record(struct server *x, const uint8_t *json, size_t len)
{
	char buf[4096], *p, *q, *m;
	uint8_t sec[ADS_SCTE35_MAX];
	size_t seclen;

	if (len >= sizeof(buf))
		return;
	memcpy(buf, json, len);
	buf[len] = '\0';
	for (p = buf; (p = strstr(p, "\"scte35_payload\"")); p = q) {
		int64_t at = -1;

		q = strchr(p + 16, '"');
		if (!q)
			return;
		p = q + 1;
		q = strchr(p, '"');
		if (!q)
			return;
		*q++ = '\0';
		/* The index of this record precedes its data. */
		for (m = p; m > buf; m--) {
			if ((m[0] == 'm' || m[0] == 'M') && m[-1] == '"' &&
			    m[1] == '"') {
				char *c = strchr(m, ':');

				if (c)
					at = strtoll(c + 1, NULL, 10);
				break;
			}
		}
		if (at < 0 || scte35_base64_decode(p, sec, sizeof(sec),
						   &seclen) != 0)
			continue;
		on_cue(x, sec, seclen, at * 1000, "track");
	}
}

/* ---- receiver events ------------------------------------------------------ */

static int add_output_track(struct server *x, struct track *t,
			    const moq_media_track_desc_t *d)
{
	moq_media_track_cfg_t c;
	char channels[16] = "";
	moq_result_t rc;

	moq_media_track_cfg_init(&c);
	c.name = d->name;
	c.media_type = t->kind == 0 ? MOQ_MEDIA_TYPE_VIDEO : MOQ_MEDIA_TYPE_AUDIO;
	c.codec = d->codec;
	c.timescale = 1000000;
	c.is_live = 1;
	c.packaging = MOQ_MEDIA_PACKAGING_RAW;
	c.init_data = d->codec_config;
	if (t->kind == 0) {
		c.width = d->has_width ? d->width : 0;
		c.height = d->has_height ? d->height : 0;
		if (d->has_framerate)
			c.framerate_millis = d->framerate_millis;
	} else {
		c.samplerate = d->has_samplerate ? d->samplerate : 0;
		if (d->channel_config.len && d->channel_config.len < sizeof(channels)) {
			memcpy(channels, d->channel_config.data,
			       d->channel_config.len);
			c.channel_config = moq_bytes_cstr(channels);
		}
	}
	if (d->has_bitrate)
		c.bitrate = d->bitrate;
	rc = moq_media_sender_add_track(x->tx, &c, &t->out);
	if (rc != MOQ_OK) {
		fprintf(stderr, "add track %s: %s\n", t->name, moq_strerror(rc));
		return -1;
	}
	return 0;
}

static bool bytes_is(moq_bytes_t b, const char *s)
{
	return b.len == strlen(s) && !memcmp(b.data, s, b.len);
}

static void on_track_event(struct server *x, const moq_media_track_event_t *ev)
{
	const moq_media_track_desc_t *d = ev->desc;
	struct track *t;
	size_t n;

	if (ev->kind == MOQ_MEDIA_CATALOG_READY) {
		x->catalog_ready = true;
		fprintf(stderr, "catalog ready\n");
		return;
	}
	if (ev->kind == MOQ_MEDIA_TRACK_ENDED) {
		const struct track *v = video_track(x);

		if (v && ev->track == v->in)
			x->input_ended = true;
		return;
	}
	if (ev->kind != MOQ_MEDIA_TRACK_ADDED || !d)
		return;
	if (bytes_is(d->packaging, "eventtimeline")) {
		if (bytes_is(d->event_type, SCTE35_EVENT_TYPE) && x->use_track &&
		    !x->scte35_in) {
			moq_result_t rc = moq_media_receiver_subscribe_track(
				x->rx, ev->track, NULL);

			x->scte35_in = ev->track;
			fprintf(stderr, "SCTE-35 track %.*s: %s\n",
				(int)d->name.len, (const char *)d->name.data,
				rc == MOQ_OK ? "subscribed" : moq_strerror(rc));
		}
		return;
	}
	if (d->info.media_type != MOQ_MEDIA_TYPE_VIDEO &&
	    d->info.media_type != MOQ_MEDIA_TYPE_AUDIO)
		return;
	if (d->info.packaging != MOQ_MEDIA_PACKAGING_RAW &&
	    d->info.packaging != MOQ_MEDIA_PACKAGING_CMAF) {
		fprintf(stderr, "track %.*s: only LOC or CMAF input\n",
			(int)d->name.len, (const char *)d->name.data);
		return;
	}
	if (x->ntracks == MAX_TRACKS)
		return;
	t = &x->tracks[x->ntracks];
	memset(t, 0, sizeof(*t));
	t->in = ev->track;
	t->kind = d->info.media_type == MOQ_MEDIA_TYPE_VIDEO ? 0 : 1;
	if (t->kind == 0 && video_track(x)) {
		fprintf(stderr, "track %.*s: one video track only, skipped\n",
			(int)d->name.len, (const char *)d->name.data);
		return;
	}
	n = d->name.len < sizeof(t->name) - 1 ? d->name.len : sizeof(t->name) - 1;
	memcpy(t->name, d->name.data, n);
	t->length_size = ads_avcc_length_size(d->codec_config.data,
					       d->codec_config.len);
	t->timescale = d->info.timescale ? d->info.timescale : 1000000;
	if (t->kind == 0 && x->ads[0].video_config_len &&
	    (x->ads[0].video_config_len != d->codec_config.len ||
	     memcmp(x->ads[0].video_config, d->codec_config.data,
		    d->codec_config.len)))
		fprintf(stderr, "warning: the ads' avcC differs from the live "
			"one; they rely on in-band SPS/PPS\n");
	if (add_output_track(x, t, d) < 0)
		return;
	if (t->kind == 0 && x->signals) {
		moq_media_event_track_cfg_t ec = {
			.struct_size = sizeof(ec),
			.name = moq_bytes_cstr(ADS_SIGNAL_TRACK),
			.event_type = moq_bytes_cstr(ADS_SIGNAL_EVENT_TYPE),
			.history = 1,   /* each object replaces the one before */
		};
		moq_result_t rc = moq_media_sender_add_event_track(
			x->tx, t->out, &ec, &x->creatives);

		if (rc == MOQ_OK)
			rc = signal_publish(x);
		fprintf(stderr, "ad creative signaling track %s: %s\n",
			ADS_SIGNAL_TRACK,
			rc == MOQ_OK ? "added" : moq_strerror(rc));
	}
	x->ntracks++;
	fprintf(stderr, "track %s (%s %.*s) -> republished\n", t->name,
		t->kind ? "audio" : "video", (int)d->codec.len,
		(const char *)d->codec.data);
}

/* The latest live video time: releases the cues that waited for it. */
static void note_live(struct server *x, const struct track *t, int64_t ts)
{
	if (t->kind != 0)
		return;
	x->live_us = ts;
	if (x->have_live)
		return;
	x->have_live = true;
	for (size_t i = 0; i < x->nearly; i++)
		on_cue_now(x, x->early[i].sec, x->early[i].len,
			   x->early[i].splice_us, x->early[i].source);
	x->nearly = 0;
}

static uint32_t rd_be(const uint8_t *p, int n)
{
	uint32_t v = 0;

	for (int i = 0; i < n; i++)
		v = v << 8 | p[i];
	return v;
}

/*
 * Copy the length-prefixed access unit @au into @out without the SEI NAL
 * units that carry the demo's SCTE-35 UUID. Returns the new length (equal to
 * @len when there was none).
 */
static size_t strip_scte35_sei(const uint8_t *au, size_t len, int ls,
			       uint8_t *out)
{
	size_t in = 0, o = 0;

	while (in + (size_t)ls <= len) {
		uint32_t n = rd_be(au + in, ls);
		const uint8_t *nal = au + in + ls;
		bool drop = false;

		if (n == 0 || in + ls + n > len)
			break;
		if ((nal[0] & 0x1f) == 6 && n > 16) {
			for (uint32_t i = 1; i + 16 <= n; i++) {
				if (!memcmp(nal + i, ads_scte35_sei_uuid, 16)) {
					drop = true;
					break;
				}
			}
		}
		if (!drop) {
			memcpy(out + o, au + in, ls + n);
			o += ls + n;
		}
		in += ls + n;
	}
	return o;
}

static void on_loc_object(struct server *x, struct track *t,
			  const moq_media_object_t *o)
{
	int64_t ts = (int64_t)o->presentation_time_us;
	const uint8_t *data = o->payload.data;
	size_t len = o->payload.len;
	struct ads_scte35_found f;
	uint8_t *clean = NULL;

	note_live(x, t, ts);
	if (t->kind == 0 && ads_scte35_find_sei(data, len, t->length_size,
						 &f)) {
		if (x->use_sei)
			on_cue(x, f.section, f.len, ts, "sei");
		clean = malloc(len);
		if (clean) {
			len = strip_scte35_sei(data, len, t->length_size, clean);
			data = clean;
			x->sei_stripped++;
		}
	}
	on_live_frame(x, t, data, len, o->keyframe, o->group_id, ts);
	free(clean);
}

#define CMAF_NON_SYNC 0x00010000u       /* sample_is_non_sync_sample */

/* Map a CMAF track's media clock (tfdt) to wall-clock time, the timeline
 * of the LOC output. The object's capture time is used when it carries one,
 * else its arrival time. Objects from the relay's cache arrive after their
 * capture, which would put the output ahead of the wall clock (a negative
 * latency in the player), so the offset keeps the smallest value seen over
 * the first CLOCK_SETTLE_US and the track is held until it settles.
 * Returns false while the track is held. */
static bool cmaf_clock(struct track *t, const moq_media_object_t *o)
{
	int64_t now = now_ms() * 1000;
	int64_t wall = o->has_capture_time ? (int64_t)o->capture_time_us : now;
	int64_t offset = wall - (int64_t)o->decode_time_us;

	if (!t->has_clock) {
		t->has_clock = true;
		t->clock_offset_us = offset;
		t->clock_settle_until = now + CLOCK_SETTLE_US;
	} else if (now < t->clock_settle_until && offset < t->clock_offset_us) {
		t->clock_offset_us = offset;
	}
	if (now < t->clock_settle_until)
		return false;
	if (!t->clock_logged) {
		t->clock_logged = true;
		fprintf(stderr, "clock: %s from %s, offset %" PRId64 " us\n",
			t->name, o->has_capture_time ? "capture time" : "arrival",
			t->clock_offset_us);
	}
	return true;
}

static void on_cmaf_object(struct server *x, struct track *t,
			   const moq_media_object_t *o)
{
	const uint8_t *p;
	size_t left;
	int64_t dts;
	struct ads_scte35_found f;

	if (!o->fragment.len || !o->sample_count || !o->samples ||
	    o->mdat_offset + o->mdat_len > o->fragment.len)
		return;
	if (!cmaf_clock(t, o))
		return;
	dts = (int64_t)o->decode_time_us;
	note_live(x, t, dts + t->clock_offset_us);
	if (ads_scte35_find_emsg(o->fragment.data, o->fragment.len, &f) &&
	    x->use_emsg) {
		int64_t at = f.has_emsg_time && f.timescale
			? (int64_t)(f.presentation_time * 1000000 / f.timescale)
			: dts;

		on_cue(x, f.section, f.len, at + t->clock_offset_us, "emsg");
	}

	p = o->fragment.data + o->mdat_offset;
	left = o->mdat_len;
	for (size_t i = 0; i < o->sample_count; i++) {
		const moq_cmaf_sample_t *sm = &o->samples[i];
		bool key = i == 0 ? o->keyframe : !(sm->flags & CMAF_NON_SYNC);
		int64_t cto = (int64_t)sm->composition_offset * 1000000 /
			      t->timescale;

		if (sm->size > left)
			break;
		on_live_frame(x, t, p, sm->size, key, o->group_id,
			      dts + cto + t->clock_offset_us);
		p += sm->size;
		left -= sm->size;
		dts += (int64_t)sm->duration * 1000000 / t->timescale;
	}
}

static void on_object(struct server *x, const moq_media_object_t *o)
{
	struct track *t = find_track(x, o->track);

	if (!t || o->status != MOQ_OBJECT_NORMAL)
		return;
	t->objects_in++;
	if (o->packaging == MOQ_MEDIA_PACKAGING_CMAF)
		on_cmaf_object(x, t, o);
	else if (o->payload.len)
		on_loc_object(x, t, o);
}

/* ---- main ---------------------------------------------------------------- */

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

static void print_stats(const struct server *x)
{
	fprintf(stderr, "stats: cues=%" PRIu64 " (stale %" PRIu64 ") breaks=%"
		PRIu64 " sei_stripped=%" PRIu64, x->cues, x->stale, x->breaks,
		x->sei_stripped);
	for (size_t i = 0; i < x->ntracks; i++)
		fprintf(stderr, " %s=in %" PRIu64 "/live %" PRIu64 "/ad %" PRIu64,
			x->tracks[i].name, x->tracks[i].objects_in,
			x->tracks[i].objects_live, x->tracks[i].objects_ad);
	fprintf(stderr, "\n");
}

static void heartbeat(struct server *x)
{
	const struct track *v = video_track(x);
	const struct brk *b = &x->brk;
	const char *mode = b->state == BRK_PENDING ? "scheduled" :
			   b->state == BRK_ACTIVE && v && !v->returned ? "ad" :
			   "live";

	if (x->monitor_fd < 0 || !v)
		return;
	status(x, x->live_us, "{\"state\":\"tick\",\"mode\":\"%s\","
	       "\"event_id\":%u,\"ad\":\"%s\",\"video_in\":%" PRIu64 ","
	       "\"video_live\":%" PRIu64 ",\"video_ad\":%" PRIu64 ","
	       "\"cues\":%" PRIu64 ",\"breaks\":%" PRIu64 "}", mode,
	       b->state != BRK_IDLE ? b->event_id : 0,
	       !strcmp(mode, "ad") ? slot_ad(x, v->slot)->name : "",
	       v->objects_in, v->objects_live, v->objects_ad, x->cues,
	       x->breaks);
}

static int run(struct server *x)
{
	time_t last = time(NULL);
	int64_t last_beat = 0;

	while (!stop) {
		moq_media_track_event_t ev;
		moq_media_event_object_t eo;
		moq_media_object_t obj;
		moq_result_t rc;
		bool busy = false;

		while (moq_media_receiver_poll_track(x->rx, &ev, sizeof(ev)) ==
		       MOQ_OK)
			on_track_event(x, &ev);
		while (moq_media_receiver_poll_event(x->rx, &eo, sizeof(eo)) ==
		       MOQ_OK) {
			if (eo.track == x->scte35_in)
				on_track_record(x, eo.payload.data,
						eo.payload.len);
			moq_media_event_object_cleanup(&eo);
		}
		rc = moq_media_receiver_poll_object(x->rx, &obj, sizeof(obj));
		if (rc == MOQ_OK) {
			x->last_input_ms = now_ms();
			on_object(x, &obj);
			moq_media_object_cleanup(&obj);
			busy = true;
		} else if (rc == MOQ_ERR_CLOSED) {
			fprintf(stderr, "input session closed\n");
			return 1;
		}
		if (x->input_ended || (x->last_input_ms &&
		    now_ms() - x->last_input_ms > INPUT_IDLE_MS)) {
			fprintf(stderr, "input ended\n");
			return 1;
		}
		if (moq_media_sender_is_fatal(x->tx)) {
			fprintf(stderr, "output session failed (0x%" PRIx64 ")\n",
				moq_media_sender_fatal_code(x->tx));
			return 1;
		}
		if (!busy) {
			rc = moq_media_receiver_wait(x->rx, WAIT_US);
			if (rc == MOQ_ERR_CLOSED || rc == MOQ_ERR_INTERRUPTED)
				return 1;
		}
		if (now_ms() - last_beat >= 1000) {
			signal_repeat(x);
			heartbeat(x);
			last_beat = now_ms();
		}
		if (time(NULL) - last >= 10) {
			print_stats(x);
			last = time(NULL);
		}
	}
	return 0;
}

static void usage(const char *prog)
{
	fprintf(stderr, "usage: %s URL IN_NS OUT_NS AD.mp4 [AD.mp4...] "
		"[--insecure] [--source track|sei|emsg|any] [--monitor HOST:PORT] "
		"[--sign-key KEY.pem --kid ID --beacons URL --click-through URL "
		"[--sgai ADS_PREFIX --ads-relay URL]]\n",
		prog);
}

/* The records need a key to sign with and names that they can carry. */
static int signal_setup(struct server *x, const char *key, const char *kid)
{
	if (!key || !kid) {
		fprintf(stderr, "the ad-creative track needs --sign-key and "
			"--kid\n");
		return -1;
	}
	if (!ads_signal_cfg_ok(&x->signal))
		return -1;
	for (unsigned i = 0; i < x->nads; i++)
		if (!ads_signal_name_ok(x->ads[i].name)) {
			fprintf(stderr, "bad ad name %s\n", x->ads[i].name);
			return -1;
		}
	x->signer = ads_signer_open(key, kid);
	x->signal.signer = x->signer;
	return x->signer ? 0 : -1;
}

int main(int argc, char **argv)
{
	static struct server x;
	moq_bytes_t in_parts[NS_PARTS_MAX], out_parts[NS_PARTS_MAX];
	char in_ns[256], out_ns[256];
	const char *source = "any", *sign_key = NULL, *kid = NULL;
	moq_endpoint_t *ep_in = NULL, *ep_out = NULL;
	moq_media_receiver_cfg_t rcfg;
	moq_media_sender_cfg_t scfg;
	bool insecure = false;
	int ret = 1;

	if (argc < 5) {
		usage(argv[0]);
		return 2;
	}
	x.monitor_fd = -1;
	for (int i = 4; i < argc; i++) {
		if (!strcmp(argv[i], "--insecure")) {
			insecure = true;
		} else if (!strcmp(argv[i], "--source") && i + 1 < argc) {
			source = argv[++i];
		} else if (!strcmp(argv[i], "--sgai") && i + 1 < argc) {
			x.sgai = true;
			x.signal.ns_prefix = argv[++i];
		} else if (!strcmp(argv[i], "--ads-relay") && i + 1 < argc) {
			x.signal.relay = argv[++i];
		} else if (!strcmp(argv[i], "--click-through") && i + 1 < argc) {
			x.signal.click_through = argv[++i];
		} else if (!strcmp(argv[i], "--beacons") && i + 1 < argc) {
			x.signal.beacons = argv[++i];
		} else if (!strcmp(argv[i], "--sign-key") && i + 1 < argc) {
			sign_key = argv[++i];
		} else if (!strcmp(argv[i], "--kid") && i + 1 < argc) {
			kid = argv[++i];
		} else if (!strcmp(argv[i], "--monitor") && i + 1 < argc) {
			if (open_monitor(&x, argv[++i]) < 0) {
				fprintf(stderr, "bad --monitor %s\n", argv[i]);
				return 2;
			}
		} else if (argv[i][0] == '-') {
			usage(argv[0]);
			return 2;
		} else if (x.nads < MAX_ADS) {
			if (ad_load(argv[i], &x.ads[x.nads]) < 0)
				return 1;
			x.nads++;
		}
	}
	if (!x.nads) {
		usage(argv[0]);
		return 2;
	}
	x.use_track = !strcmp(source, "track") || !strcmp(source, "any");
	x.use_sei = !strcmp(source, "sei") || !strcmp(source, "any");
	x.use_emsg = !strcmp(source, "emsg") || !strcmp(source, "any");
	if (!x.use_track && !x.use_sei && !x.use_emsg) {
		usage(argv[0]);
		return 2;
	}
	x.signals = x.sgai || sign_key;
	if (x.signals && signal_setup(&x, sign_key, kid) < 0)
		return 2;

	signal(SIGINT, on_signal);
	signal(SIGTERM, on_signal);
	snprintf(in_ns, sizeof(in_ns), "%s", argv[2]);
	snprintf(out_ns, sizeof(out_ns), "%s", argv[3]);
	x.in_name = argv[2];
	x.out_name = argv[3];

	ep_in = connect_to(argv[1], insecure);
	ep_out = connect_to(argv[1], insecure);
	if (!ep_in || !ep_out) {
		fprintf(stderr, "connect failed\n");
		goto out;
	}

	moq_media_sender_cfg_init_live_sized(&scfg, sizeof(scfg));
	scfg.endpoint = NULL;
	scfg.namespace_.parts = out_parts;
	scfg.namespace_.count = split_namespace(out_ns, out_parts, NS_PARTS_MAX);
	scfg.publish_tracks = 1;
	scfg.drop_without_demand = 1;
	scfg.catalog_revision = MOQ_MSF_REVISION_02; /* event tracks need it */
	if (moq_media_sender_attach(ep_out, &scfg, &x.tx) != MOQ_OK) {
		fprintf(stderr, "sender attach failed\n");
		goto out;
	}

	moq_media_receiver_cfg_init_live(&rcfg);
	rcfg.endpoint = NULL;
	rcfg.namespace_.parts = in_parts;
	rcfg.namespace_.count = split_namespace(in_ns, in_parts, NS_PARTS_MAX);
	rcfg.auto_subscribe = true;
	if (moq_media_receiver_attach(ep_in, &rcfg, &x.rx) != MOQ_OK) {
		fprintf(stderr, "receiver attach failed\n");
		goto out;
	}

	fprintf(stderr, "%s: %s -> %s, %u ads, cues from %s\n",
		x.sgai ? "sgai" : "ssai", argv[2],
		argv[3], x.nads, source);
	ret = run(&x);
	print_stats(&x);
out:
	if (x.rx)
		moq_media_receiver_destroy(x.rx);
	if (x.tx)
		moq_media_sender_destroy(x.tx);
	if (ep_in) {
		moq_endpoint_stop(ep_in);
		moq_endpoint_destroy(ep_in);
	}
	if (ep_out) {
		moq_endpoint_stop(ep_out);
		moq_endpoint_destroy(ep_out);
	}
	ads_signer_free(x.signer);
	return ret;
}
