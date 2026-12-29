/*
 * See ad_signal.h. The record is written in its canonical form (RFC 8785)
 * from the start: members in order, no spaces, numbers as ECMAScript writes
 * them. The bytes that are signed are then the bytes that go out.
 */
#include "ad_signal.h"

#include <openssl/rand.h>

#include <inttypes.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#define SKIP_OFFSET_US     3000000      /* the viewer can skip from here */
#define PROGRESS_OFFSET_US 2000000

/* When an event happens: at a quarter of the creative, at a fixed offset or
 * when the viewer or the player does something. */
enum { ON_ACTION = -1, AT_START = 0, AT_END = 4, AT_PROGRESS };

struct event {
	const char *type;               /* SVTA 2053 name, and the URL's end */
	int when;
	bool sgai_only;                 /* a stitched live ad has no such event */
};

/* The 19 types of SVTA 2053, between these two tables. */
static const struct event slot_events[] = {
	{ "loaded", ON_ACTION, false },
	{ "impression", AT_START, false },
	{ "start", AT_START, false },
	{ "progress", AT_PROGRESS, false },
	{ "firstQuartile", 1, false },
	{ "midpoint", 2, false },
	{ "thirdQuartile", 3, false },
	{ "complete", AT_END, false },
	{ "mute", ON_ACTION, false },
	{ "unmute", ON_ACTION, false },
	{ "pause", ON_ACTION, true },
	{ "resume", ON_ACTION, true },
	{ "skip", ON_ACTION, true },
	{ "playerExpand", ON_ACTION, false },
	{ "playerCollapse", ON_ACTION, false },
	{ "clickTracking", ON_ACTION, false },
	{ "error", ON_ACTION, false },
};

static const struct event pod_events[] = {
	{ "podStart", AT_START, false },
	{ "podEnd", AT_END, false },
};

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))

struct text {
	char *buf;
	size_t cap;
	size_t len;
	bool full;
};

/* The player gets the ads itself, instead of finding them in the stream. */
static bool is_sgai(const struct ads_signal_cfg *cfg)
{
	return cfg->relay != NULL;
}

static void put(struct text *t, const char *fmt, ...)
	__attribute__((format(printf, 2, 3)));

static void put(struct text *t, const char *fmt, ...)
{
	va_list ap;
	int n;

	if (t->full)
		return;
	va_start(ap, fmt);
	n = vsnprintf(t->buf + t->len, t->cap - t->len, fmt, ap);
	va_end(ap);
	if (n < 0 || (size_t)n >= t->cap - t->len)
		t->full = true;
	else
		t->len += (size_t)n;
}

/* A MediaTime: seconds, to the millisecond, with no trailing zeros. */
static void put_seconds(struct text *t, int64_t us)
{
	int64_t ms = (us + 500) / 1000;
	int frac = (int)(ms % 1000);
	int digits = 3;

	put(t, "%" PRId64, ms / 1000);
	if (!frac)
		return;
	for (; frac % 10 == 0; frac /= 10)
		digits--;
	put(t, ".%0*d", digits, frac);
}

/* One TrackingEvent. @offset_us < 0: its type says when it happens. */
static void put_event(struct text *t, const struct ads_signal_cfg *cfg,
		      const struct ads_capability *cap, const char *type,
		      int64_t offset_us)
{
	if (!t->full && t->buf[t->len - 1] != '[')
		put(t, ",");
	put(t, "{");
	if (offset_us >= 0) {
		put(t, "\"offset\":");
		put_seconds(t, offset_us);
		put(t, ",");
	}
	put(t, "\"type\":\"%s\",\"urls\":[\"%s/c/%s/%s\"]}", type,
	    cfg->beacons, cap->hex, type);
}

enum { NO_TIME = -1, NEVER = -2 };

/* When an event of @s happens, from the start of the ad. An ad that the break
 * end cuts never gets to those past the cut, "complete" among them. */
static int64_t slot_event_at(const struct ads_slot *s, const struct event *e)
{
	bool whole = s->creative_us <= s->duration_us;
	int64_t at;

	if (e->when == ON_ACTION)
		return NO_TIME;
	if (e->when == AT_END)
		return whole ? s->duration_us : NEVER;
	at = e->when == AT_PROGRESS ? PROGRESS_OFFSET_US
				    : e->when * s->creative_us / 4;
	return at < s->duration_us ? at : NEVER;
}

/*
 * The events of a slot. A receiver takes the quartiles from the slot's
 * length. That is wrong for a creative that the break end cuts: there each
 * one carries its real offset.
 */
static void put_slot_tracking(struct text *t, const struct ads_signal_cfg *cfg,
			      const struct ads_slot *s)
{
	bool cut = s->creative_us > s->duration_us;

	put(t, "\"tracking\":[");
	for (size_t i = 0; i < COUNT(slot_events); i++) {
		const struct event *e = &slot_events[i];
		int64_t at = slot_event_at(s, e);
		bool say = e->when == AT_PROGRESS ||
			   (cut && e->when > AT_START);

		if (at == NEVER || (e->sgai_only && !is_sgai(cfg)))
			continue;
		put_event(t, cfg, &s->cap, e->type, say ? at : -1);
	}
	put(t, "]");
}

/* "ads/ads" -> "ads-ads", as an MSF URL writes a namespace. */
static void put_msf_url(struct text *t, const struct ads_signal_cfg *cfg,
			const char *ad)
{
	put(t, "%s#msf:", cfg->relay);
	for (const char *p = cfg->ns_prefix; *p; p++)
		put(t, "%c", *p == '/' ? '-' : *p);
	put(t, "-%s--catalog", ad);
}

static void put_slot(struct text *t, const struct ads_signal_cfg *cfg,
		     const struct ads_slot *s)
{
	put(t, "{\"clickThrough\":\"%s\",\"duration\":", cfg->click_through);
	put_seconds(t, s->duration_us);
	put(t, ",\"identifiers\":[{\"scheme\":\"urn:com:example:ads:id\","
	       "\"value\":\"%s\"}]", s->ad);
	if (is_sgai(cfg)) {
		put(t, ",\"media\":[{\"id\":\"%s\","
		       "\"type\":\"application/moqt\",\"uri\":\"", s->ad);
		put_msf_url(t, cfg, s->ad);
		put(t, "\"}]");
	}
	if (is_sgai(cfg) && s->duration_us > SKIP_OFFSET_US) {
		put(t, ",\"skipOffset\":");
		put_seconds(t, SKIP_OFFSET_US);
	}
	put(t, ",\"start\":");
	put_seconds(t, s->start_us);
	put(t, ",");
	put_slot_tracking(t, cfg, s);
	put(t, ",\"type\":\"linear\"}");
}

#define NAME_CHARS "ABCDEFGHIJKLMNOPQRSTUVWXYZ" \
		   "abcdefghijklmnopqrstuvwxyz0123456789_"

static bool only(const char *s, const char *set)
{
	return *s && s[strspn(s, set)] == '\0';
}

int ads_signal_name_ok(const char *name)
{
	return only(name, NAME_CHARS);
}

static bool url_ok(const char *what, const char *url, const char *scheme)
{
	if (url && !strncmp(url, scheme, strlen(scheme)) &&
	    only(url, NAME_CHARS "-./:"))
		return true;
	fprintf(stderr, "bad %s URL: %s (%s only)\n", what,
		url ? url : "missing", scheme);
	return false;
}

int ads_signal_cfg_ok(const struct ads_signal_cfg *cfg)
{
	if (cfg->ns_prefix || cfg->relay) {
		if (!cfg->ns_prefix || !only(cfg->ns_prefix, NAME_CHARS "/")) {
			fprintf(stderr, "bad ads namespace\n");
			return 0;
		}
		if (!url_ok("relay", cfg->relay, "moqt://"))
			return 0;
	}
	return url_ok("beacons", cfg->beacons, "https://") &&
	       url_ok("click-through", cfg->click_through, "https://");
}

static int new_capability(struct ads_capability *cap)
{
	uint8_t raw[ADS_CAP_LEN / 2];

	if (RAND_bytes(raw, sizeof(raw)) != 1)
		return -1;
	for (size_t i = 0; i < sizeof(raw); i++)
		snprintf(cap->hex + 2 * i, 3, "%02x", raw[i]);
	return 0;
}

int ads_pod_new_capabilities(struct ads_pod *pod)
{
	if (new_capability(&pod->cap) < 0)
		return -1;
	for (size_t i = 0; i < pod->nslots; i++)
		if (new_capability(&pod->slots[i].cap) < 0)
			return -1;
	return 0;
}

size_t ads_pod_record(const struct ads_pod *pod,
		      const struct ads_signal_cfg *cfg, int64_t iat,
		      char *out, size_t cap)
{
	struct text t = { .buf = out, .cap = cap };
	char sig[ADS_SIG_MAX];

	put(&t, "{\"M\":%" PRId64 ",\"data\":{\"payload\":[{\"duration\":",
	    pod->splice_us / 1000);
	put_seconds(&t, pod->duration_us);
	if (is_sgai(cfg))
		put(&t, ",\"extensions\":{\"org.openmoq\":"
			"{\"resume\":\"live\"}}");
	put(&t, ",\"slots\":[");
	for (size_t i = 0; i < pod->nslots; i++) {
		if (i)
			put(&t, ",");
		put_slot(&t, cfg, &pod->slots[i]);
	}
	put(&t, "],\"tracking\":[");
	for (size_t i = 0; i < COUNT(pod_events); i++)
		put_event(&t, cfg, &pod->cap, pod_events[i].type, -1);
	put(&t, "]}],\"type\":\"pod\",\"version\":2}}");
	if (t.full ||
	    ads_sign_record(cfg->signer, t.buf, t.len, iat, sig,
			    sizeof(sig)) < 0)
		return 0;

	/* "sig" goes last in the canonical order: inside the closing brace. */
	t.len--;
	put(&t, ",\"sig\":\"%s\"}", sig);
	return t.full ? 0 : t.len;
}

void ads_pod_events(const struct ads_pod *pod, int64_t from_us, int64_t to_us,
		    ads_event_fn fn, void *arg)
{
	if (from_us < 0 && to_us >= 0)
		fn(arg, &pod->cap, "podStart");
	for (size_t i = 0; i < pod->nslots; i++) {
		const struct ads_slot *s = &pod->slots[i];

		for (size_t j = 0; j < COUNT(slot_events); j++) {
			int64_t at = slot_event_at(s, &slot_events[j]);

			if (at < 0)
				continue;
			at += s->start_us;
			if (at > from_us && at <= to_us)
				fn(arg, &s->cap, slot_events[j].type);
		}
	}
	if (pod->duration_us > from_us && pod->duration_us <= to_us)
		fn(arg, &pod->cap, "podEnd");
}
