/*
 * JSON helpers: a log/UI summary of a decoded section, and the MSF event
 * timeline record of draft-wilaw-moq-scte35-event-timeline-00.
 */
#include "scte35/scte35.h"

#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>

struct sbuf {
	char *p;
	size_t cap;
	size_t len;
	int overflow;
};

static void sb_printf(struct sbuf *b, const char *fmt, ...)
{
	va_list ap;
	int n;

	if (b->overflow)
		return;
	va_start(ap, fmt);
	n = vsnprintf(b->p + b->len, b->cap - b->len, fmt, ap);
	va_end(ap);
	if (n < 0 || (size_t)n >= b->cap - b->len) {
		b->overflow = 1;
		return;
	}
	b->len += (size_t)n;
}

static const char *jbool(int v)
{
	return v ? "true" : "false";
}

static void json_insert(struct sbuf *b, const struct scte35_splice_insert *si)
{
	sb_printf(b, ",\"event_id\":%" PRIu32 ",\"cancel\":%s", si->event_id,
		  jbool(si->cancel));
	if (si->cancel)
		return;
	sb_printf(b, ",\"out_of_network\":%s,\"immediate\":%s",
		  jbool(si->out_of_network), jbool(si->immediate));
	if (si->has_pts)
		sb_printf(b, ",\"pts_time\":%" PRIu64, si->pts);
	if (si->has_duration)
		sb_printf(b, ",\"break_duration\":%" PRIu64
			  ",\"auto_return\":%s", si->duration,
			  jbool(si->auto_return));
	sb_printf(b, ",\"unique_program_id\":%u,\"avail_num\":%u"
		  ",\"avails_expected\":%u", si->unique_program_id,
		  si->avail_num, si->avails_expected);
}

static void json_segment(struct sbuf *b, const struct scte35_segmentation *sg)
{
	sb_printf(b, "{\"event_id\":%" PRIu32 ",\"cancel\":%s", sg->event_id,
		  jbool(sg->cancel));
	if (!sg->cancel) {
		sb_printf(b, ",\"type_id\":%u", sg->type_id);
		if (sg->has_duration)
			sb_printf(b, ",\"duration\":%" PRIu64, sg->duration);
		sb_printf(b, ",\"upid_type\":%u,\"upid\":\"", sg->upid_type);
		for (size_t i = 0; i < sg->upid_len; i++)
			sb_printf(b, "%02x", sg->upid[i]);
		sb_printf(b, "\",\"segment_num\":%u,\"segments_expected\":%u",
			  sg->segment_num, sg->segments_expected);
	}
	sb_printf(b, "}");
}

int scte35_to_json(const struct scte35_section *s, char *out, size_t cap)
{
	struct sbuf b = { .p = out, .cap = cap };
	uint64_t v;

	if (!s || !out || !cap)
		return SCTE35_ERR_INVAL;
	sb_printf(&b, "{\"command\":\"%s\",\"command_type\":%u"
		  ",\"pts_adjustment\":%" PRIu64,
		  scte35_command_name(s->command_type), s->command_type,
		  s->pts_adjustment);
	if (s->command_type == SCTE35_CMD_SPLICE_INSERT)
		json_insert(&b, &s->insert);
	if (s->command_type == SCTE35_CMD_TIME_SIGNAL &&
	    s->time_signal_has_pts)
		sb_printf(&b, ",\"pts_time\":%" PRIu64, s->time_signal_pts);
	if (s->seg_count) {
		sb_printf(&b, ",\"segmentation\":[");
		for (size_t i = 0; i < s->seg_count; i++) {
			sb_printf(&b, i ? "," : "");
			json_segment(&b, &s->seg[i]);
		}
		sb_printf(&b, "]");
	}
	sb_printf(&b, ",\"break_start\":%s,\"break_end\":%s",
		  jbool(scte35_is_break_start(s)),
		  jbool(scte35_is_break_end(s)));
	if (scte35_break_duration(s, &v))
		sb_printf(&b, ",\"duration_ms\":%" PRIu64, v / 90);
	if (scte35_effective_pts(s, &v))
		sb_printf(&b, ",\"media_time_ms\":%" PRIu64, v / 90);
	sb_printf(&b, "}");
	return b.overflow ? SCTE35_ERR_NOSPACE : SCTE35_OK;
}

int scte35_timeline_record(const uint8_t *section, size_t len,
			   enum scte35_index index, uint64_t a, uint64_t b,
			   int msf02, char *out, size_t cap)
{
	char payload[4 * ((SCTE35_MAX_SECTION + 2) / 3) + 1];
	struct sbuf sb = { .p = out, .cap = cap };
	int ret;

	if (!section || !out || len > SCTE35_MAX_SECTION)
		return SCTE35_ERR_INVAL;
	ret = scte35_base64_encode(section, len, payload, sizeof(payload));
	if (ret != SCTE35_OK)
		return ret;

	switch (index) {
	case SCTE35_INDEX_M:
		sb_printf(&sb, "{\"%s\":%" PRIu64, msf02 ? "M" : "m", a);
		break;
	case SCTE35_INDEX_L:
		sb_printf(&sb, "{\"%s\":[%" PRIu64 ",%" PRIu64 "]",
			  msf02 ? "L" : "l", a, b);
		break;
	case SCTE35_INDEX_T:
		sb_printf(&sb, "{\"%s\":%" PRIu64, msf02 ? "T" : "t", a);
		break;
	default:
		return SCTE35_ERR_INVAL;
	}
	sb_printf(&sb, ",\"data\":{\"scte35_payload\":\"%s\"}}", payload);
	return sb.overflow ? SCTE35_ERR_NOSPACE : SCTE35_OK;
}
