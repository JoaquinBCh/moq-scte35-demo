/*
 * libscte35 -- SCTE 35 splice_info_section() encoder/decoder.
 * Field layout follows ANSI/SCTE 35 2022, section 9.
 */
#include "scte35/scte35.h"

#include <string.h>

#define TABLE_ID          0xFC
#define CUEI_IDENTIFIER   0x43554549u /* "CUEI" */
#define SEG_DESCRIPTOR    0x02
#define TIER_ALL          0xFFF
#define SAP_UNSPECIFIED   3
#define HEADER_BYTES      14 /* table_id .. splice_command_type */
#define CRC_BYTES         4

/* ---- bit writer / reader (MSB first) ----------------------------------- */

struct bitw {
	uint8_t *buf;
	size_t cap;
	size_t bit;     /* bits written */
	int overflow;
};

static void put_bits(struct bitw *w, uint64_t v, unsigned int n)
{
	while (n--) {
		size_t byte = w->bit >> 3;
		unsigned int shift = 7 - (unsigned int)(w->bit & 7);

		if (byte >= w->cap) {
			w->overflow = 1;
			return;
		}
		if (shift == 7)
			w->buf[byte] = 0;
		w->buf[byte] |= (uint8_t)(((v >> n) & 1u) << shift);
		w->bit++;
	}
}

struct bitr {
	const uint8_t *buf;
	size_t len;     /* bytes */
	size_t bit;
	int underflow;
};

static uint64_t get_bits(struct bitr *r, unsigned int n)
{
	uint64_t v = 0;

	while (n--) {
		size_t byte = r->bit >> 3;

		if (byte >= r->len) {
			r->underflow = 1;
			return 0;
		}
		v = (v << 1) | ((r->buf[byte] >> (7 - (r->bit & 7))) & 1u);
		r->bit++;
	}
	return v;
}

static size_t bytepos(const struct bitr *r)
{
	return r->bit >> 3;
}

/* ---- CRC ---------------------------------------------------------------- */

uint32_t scte35_crc32(const uint8_t *buf, size_t len)
{
	uint32_t crc = 0xFFFFFFFFu;
	size_t i;
	int b;

	for (i = 0; i < len; i++) {
		crc ^= (uint32_t)buf[i] << 24;
		for (b = 0; b < 8; b++)
			crc = (crc & 0x80000000u) ? (crc << 1) ^ 0x04C11DB7u
						  : crc << 1;
	}
	return crc;
}

/* ---- encode ------------------------------------------------------------- */

static void put_splice_time(struct bitw *w, int has_pts, uint64_t pts)
{
	put_bits(w, has_pts ? 1 : 0, 1);
	if (has_pts) {
		put_bits(w, 0x3F, 6);
		put_bits(w, pts & SCTE35_PTS_MASK, 33);
	} else {
		put_bits(w, 0x7F, 7);
	}
}

static int put_splice_insert(struct bitw *w, const struct scte35_splice_insert *si)
{
	put_bits(w, si->event_id, 32);
	put_bits(w, si->cancel ? 1 : 0, 1);
	put_bits(w, 0x7F, 7);
	if (si->cancel)
		return SCTE35_OK;
	if (si->immediate && si->has_pts)
		return SCTE35_ERR_INVAL;

	put_bits(w, si->out_of_network ? 1 : 0, 1);
	put_bits(w, 1, 1);              /* program_splice_flag */
	put_bits(w, si->has_duration ? 1 : 0, 1);
	put_bits(w, si->immediate ? 1 : 0, 1);
	put_bits(w, 1, 1);              /* event_id_compliance_flag */
	put_bits(w, 0x7, 3);
	if (!si->immediate)
		put_splice_time(w, si->has_pts, si->pts);
	if (si->has_duration) {
		put_bits(w, si->auto_return ? 1 : 0, 1);
		put_bits(w, 0x3F, 6);
		put_bits(w, si->duration & SCTE35_PTS_MASK, 33);
	}
	put_bits(w, si->unique_program_id, 16);
	put_bits(w, si->avail_num, 8);
	put_bits(w, si->avails_expected, 8);
	return SCTE35_OK;
}

static int seg_has_sub_segments(uint8_t type_id)
{
	switch (type_id) {
	case 0x34: case 0x36: case 0x38: case 0x3A: case 0x44: case 0x46:
		return 1;
	default:
		return 0;
	}
}

static size_t seg_body_len(const struct scte35_segmentation *sg)
{
	size_t n = 4 + 4 + 1; /* identifier, event id, cancel byte */

	if (sg->cancel)
		return n;
	n += 1;                                 /* flags */
	n += sg->has_duration ? 5 : 0;
	n += 2 + sg->upid_len;
	n += 3;
	n += seg_has_sub_segments(sg->type_id) ? 2 : 0;
	return n;
}

static int put_segmentation(struct bitw *w, const struct scte35_segmentation *sg)
{
	if (sg->upid_len > SCTE35_MAX_UPID)
		return SCTE35_ERR_INVAL;

	put_bits(w, SEG_DESCRIPTOR, 8);
	put_bits(w, seg_body_len(sg), 8);
	put_bits(w, CUEI_IDENTIFIER, 32);
	put_bits(w, sg->event_id, 32);
	put_bits(w, sg->cancel ? 1 : 0, 1);
	put_bits(w, 1, 1);              /* event_id_compliance_indicator */
	put_bits(w, 0x3F, 6);
	if (sg->cancel)
		return SCTE35_OK;

	put_bits(w, 1, 1);              /* program_segmentation_flag */
	put_bits(w, sg->has_duration ? 1 : 0, 1);
	put_bits(w, 1, 1);              /* delivery_not_restricted_flag */
	put_bits(w, 0x1F, 5);
	if (sg->has_duration)
		put_bits(w, sg->duration & SCTE35_DURATION_MASK, 40);
	put_bits(w, sg->upid_type, 8);
	put_bits(w, sg->upid_len, 8);
	for (size_t i = 0; i < sg->upid_len; i++)
		put_bits(w, sg->upid[i], 8);
	put_bits(w, sg->type_id, 8);
	put_bits(w, sg->segment_num, 8);
	put_bits(w, sg->segments_expected, 8);
	if (seg_has_sub_segments(sg->type_id)) {
		put_bits(w, sg->sub_segment_num, 8);
		put_bits(w, sg->sub_segments_expected, 8);
	}
	return SCTE35_OK;
}

static int put_command(struct bitw *w, const struct scte35_section *s)
{
	switch (s->command_type) {
	case SCTE35_CMD_SPLICE_NULL:
		return SCTE35_OK;
	case SCTE35_CMD_SPLICE_INSERT:
		return put_splice_insert(w, &s->insert);
	case SCTE35_CMD_TIME_SIGNAL:
		put_splice_time(w, s->time_signal_has_pts, s->time_signal_pts);
		return SCTE35_OK;
	default:
		return SCTE35_ERR_UNSUPPORTED;
	}
}

/* Patch a 12-bit length field whose high nibble shares a byte with flags. */
static void patch_len12(uint8_t *p, size_t v)
{
	p[0] = (uint8_t)((p[0] & 0xF0) | ((v >> 8) & 0x0F));
	p[1] = (uint8_t)(v & 0xFF);
}

int scte35_encode(const struct scte35_section *s, uint8_t *buf, size_t cap,
		  size_t *len)
{
	struct bitw w = { .buf = buf, .cap = cap };
	size_t cmd_start, cmd_len, desc_len_pos, desc_start, total;
	uint32_t crc;
	int ret;

	if (!s || !buf || !len || s->seg_count > SCTE35_MAX_SEGMENTS)
		return SCTE35_ERR_INVAL;

	put_bits(&w, TABLE_ID, 8);
	put_bits(&w, 0, 1);                     /* section_syntax_indicator */
	put_bits(&w, 0, 1);                     /* private_indicator */
	put_bits(&w, SAP_UNSPECIFIED, 2);
	put_bits(&w, 0, 12);                    /* section_length, patched */
	put_bits(&w, 0, 8);                     /* protocol_version */
	put_bits(&w, 0, 1);                     /* encrypted_packet */
	put_bits(&w, 0, 6);                     /* encryption_algorithm */
	put_bits(&w, s->pts_adjustment & SCTE35_PTS_MASK, 33);
	put_bits(&w, 0, 8);                     /* cw_index */
	put_bits(&w, TIER_ALL, 12);
	put_bits(&w, 0, 12);                    /* splice_command_length */
	put_bits(&w, s->command_type, 8);

	cmd_start = w.bit >> 3;
	ret = put_command(&w, s);
	if (ret != SCTE35_OK)
		return ret;
	cmd_len = (w.bit >> 3) - cmd_start;

	desc_len_pos = w.bit >> 3;
	put_bits(&w, 0, 16);                    /* descriptor_loop_length */
	desc_start = w.bit >> 3;
	for (size_t i = 0; i < s->seg_count; i++) {
		ret = put_segmentation(&w, &s->seg[i]);
		if (ret != SCTE35_OK)
			return ret;
	}
	put_bits(&w, 0, 32);                    /* CRC placeholder */
	if (w.overflow)
		return SCTE35_ERR_NOSPACE;

	total = w.bit >> 3;
	patch_len12(&buf[1], total - 3);
	patch_len12(&buf[11], cmd_len);
	buf[desc_len_pos] = (uint8_t)((total - CRC_BYTES - desc_start) >> 8);
	buf[desc_len_pos + 1] = (uint8_t)(total - CRC_BYTES - desc_start);

	crc = scte35_crc32(buf, total - CRC_BYTES);
	buf[total - 4] = (uint8_t)(crc >> 24);
	buf[total - 3] = (uint8_t)(crc >> 16);
	buf[total - 2] = (uint8_t)(crc >> 8);
	buf[total - 1] = (uint8_t)crc;
	*len = total;
	return SCTE35_OK;
}

/* ---- decode ------------------------------------------------------------- */

static void get_splice_time(struct bitr *r, int *has_pts, uint64_t *pts)
{
	*has_pts = (int)get_bits(r, 1);
	if (*has_pts) {
		get_bits(r, 6);
		*pts = get_bits(r, 33);
	} else {
		get_bits(r, 7);
		*pts = 0;
	}
}

static void get_splice_insert(struct bitr *r, struct scte35_splice_insert *si)
{
	int program_splice;

	si->event_id = (uint32_t)get_bits(r, 32);
	si->cancel = (int)get_bits(r, 1);
	get_bits(r, 7);
	if (si->cancel)
		return;

	si->out_of_network = (int)get_bits(r, 1);
	program_splice = (int)get_bits(r, 1);
	si->has_duration = (int)get_bits(r, 1);
	si->immediate = (int)get_bits(r, 1);
	get_bits(r, 4);                 /* compliance flag + reserved */
	if (program_splice && !si->immediate) {
		get_splice_time(r, &si->has_pts, &si->pts);
	} else if (!program_splice) {
		/* Component splice: keep the first component's time. */
		unsigned int count = (unsigned int)get_bits(r, 8);

		for (unsigned int i = 0; i < count && !r->underflow; i++) {
			int has;
			uint64_t pts;

			get_bits(r, 8);         /* component_tag */
			if (si->immediate)
				continue;
			get_splice_time(r, &has, &pts);
			if (i == 0) {
				si->has_pts = has;
				si->pts = pts;
			}
		}
	}
	if (si->has_duration) {
		si->auto_return = (int)get_bits(r, 1);
		get_bits(r, 6);
		si->duration = get_bits(r, 33);
	}
	si->unique_program_id = (uint16_t)get_bits(r, 16);
	si->avail_num = (uint8_t)get_bits(r, 8);
	si->avails_expected = (uint8_t)get_bits(r, 8);
}

static void get_segmentation(struct bitr *r, struct scte35_segmentation *sg)
{
	int program_seg, not_restricted;

	sg->event_id = (uint32_t)get_bits(r, 32);
	sg->cancel = (int)get_bits(r, 1);
	get_bits(r, 7);
	if (sg->cancel)
		return;

	program_seg = (int)get_bits(r, 1);
	sg->has_duration = (int)get_bits(r, 1);
	not_restricted = (int)get_bits(r, 1);
	get_bits(r, 5);                 /* restriction flags or reserved */
	(void)not_restricted;
	if (!program_seg) {
		unsigned int count = (unsigned int)get_bits(r, 8);

		for (unsigned int i = 0; i < count && !r->underflow; i++)
			get_bits(r, 48);  /* tag, reserved, pts_offset */
	}
	if (sg->has_duration)
		sg->duration = get_bits(r, 40);
	sg->upid_type = (uint8_t)get_bits(r, 8);
	sg->upid_len = (uint8_t)get_bits(r, 8);
	for (size_t i = 0; i < sg->upid_len; i++) {
		uint8_t b = (uint8_t)get_bits(r, 8);

		if (i < SCTE35_MAX_UPID)
			sg->upid[i] = b;
	}
	if (sg->upid_len > SCTE35_MAX_UPID)
		sg->upid_len = SCTE35_MAX_UPID;
	sg->type_id = (uint8_t)get_bits(r, 8);
	sg->segment_num = (uint8_t)get_bits(r, 8);
	sg->segments_expected = (uint8_t)get_bits(r, 8);
	if (seg_has_sub_segments(sg->type_id) && !r->underflow &&
	    bytepos(r) + 2 <= r->len) {
		sg->sub_segment_num = (uint8_t)get_bits(r, 8);
		sg->sub_segments_expected = (uint8_t)get_bits(r, 8);
	}
}

static int get_descriptors(const uint8_t *p, size_t len,
			   struct scte35_section *out)
{
	size_t off = 0;

	while (off + 2 <= len) {
		uint8_t tag = p[off];
		size_t dlen = p[off + 1];
		const uint8_t *body = p + off + 2;

		if (off + 2 + dlen > len)
			return SCTE35_ERR_TRUNCATED;
		if (tag == SEG_DESCRIPTOR && dlen >= 4 &&
		    out->seg_count < SCTE35_MAX_SEGMENTS &&
		    ((uint32_t)body[0] << 24 | (uint32_t)body[1] << 16 |
		     (uint32_t)body[2] << 8 | body[3]) == CUEI_IDENTIFIER) {
			struct bitr r = { .buf = body + 4, .len = dlen - 4 };

			get_segmentation(&r, &out->seg[out->seg_count]);
			if (r.underflow)
				return SCTE35_ERR_TRUNCATED;
			out->seg_count++;
		}
		off += 2 + dlen;
	}
	return SCTE35_OK;
}

int scte35_decode(const uint8_t *buf, size_t len, struct scte35_section *out)
{
	struct bitr r = { .buf = buf, .len = len };
	size_t section_len, cmd_len, cmd_start, desc_len, desc_start, total;
	uint32_t crc;
	int ret;

	if (!buf || !out)
		return SCTE35_ERR_INVAL;
	memset(out, 0, sizeof(*out));
	if (len < HEADER_BYTES + 2 + CRC_BYTES)
		return SCTE35_ERR_TRUNCATED;
	if (get_bits(&r, 8) != TABLE_ID)
		return SCTE35_ERR_INVAL;
	get_bits(&r, 4);
	section_len = (size_t)get_bits(&r, 12);
	total = section_len + 3;
	if (total > len)
		return SCTE35_ERR_TRUNCATED;
	r.len = total - CRC_BYTES;

	get_bits(&r, 8);                        /* protocol_version */
	if (get_bits(&r, 1))
		return SCTE35_ERR_UNSUPPORTED;  /* encrypted_packet */
	get_bits(&r, 6);
	out->pts_adjustment = get_bits(&r, 33);
	get_bits(&r, 8);                        /* cw_index */
	get_bits(&r, 12);                       /* tier */
	cmd_len = (size_t)get_bits(&r, 12);
	out->command_type = (uint8_t)get_bits(&r, 8);

	cmd_start = bytepos(&r);
	if (out->command_type == SCTE35_CMD_SPLICE_INSERT)
		get_splice_insert(&r, &out->insert);
	else if (out->command_type == SCTE35_CMD_TIME_SIGNAL)
		get_splice_time(&r, &out->time_signal_has_pts,
				&out->time_signal_pts);
	if (r.underflow)
		return SCTE35_ERR_TRUNCATED;
	/* 0xFFF is the legacy "unknown length": trust what we parsed. */
	if (cmd_len != 0xFFF)
		r.bit = (cmd_start + cmd_len) * 8;

	if (bytepos(&r) + 2 > r.len)
		return SCTE35_ERR_TRUNCATED;
	desc_len = (size_t)get_bits(&r, 16);
	desc_start = bytepos(&r);
	if (desc_start + desc_len > r.len)
		return SCTE35_ERR_TRUNCATED;
	ret = get_descriptors(buf + desc_start, desc_len, out);
	if (ret != SCTE35_OK)
		return ret;

	crc = (uint32_t)buf[total - 4] << 24 | (uint32_t)buf[total - 3] << 16 |
	      (uint32_t)buf[total - 2] << 8 | buf[total - 1];
	if (crc != scte35_crc32(buf, total - CRC_BYTES))
		return SCTE35_ERR_CRC;
	return SCTE35_OK;
}

/* ---- semantics ---------------------------------------------------------- */

int scte35_effective_pts(const struct scte35_section *s, uint64_t *pts)
{
	uint64_t base;

	if (!s || !pts)
		return 0;
	if (s->command_type == SCTE35_CMD_SPLICE_INSERT && !s->insert.cancel &&
	    !s->insert.immediate && s->insert.has_pts)
		base = s->insert.pts;
	else if (s->command_type == SCTE35_CMD_TIME_SIGNAL &&
		 s->time_signal_has_pts)
		base = s->time_signal_pts;
	else
		return 0;
	*pts = (base + s->pts_adjustment) & SCTE35_PTS_MASK;
	return 1;
}

int scte35_break_duration(const struct scte35_section *s, uint64_t *ticks)
{
	if (!s || !ticks)
		return 0;
	if (s->command_type == SCTE35_CMD_SPLICE_INSERT &&
	    !s->insert.cancel && s->insert.has_duration) {
		*ticks = s->insert.duration;
		return 1;
	}
	for (size_t i = 0; i < s->seg_count; i++) {
		if (!s->seg[i].cancel && s->seg[i].has_duration) {
			*ticks = s->seg[i].duration;
			return 1;
		}
	}
	return 0;
}

static int seg_is_start(uint8_t t)
{
	return t == SCTE35_SEG_PROVIDER_AD_START ||
	       t == SCTE35_SEG_DISTRIBUTOR_AD_START ||
	       t == SCTE35_SEG_PROVIDER_PO_START ||
	       t == SCTE35_SEG_DISTRIBUTOR_PO_START ||
	       t == SCTE35_SEG_BREAK_START;
}

static int seg_is_end(uint8_t t)
{
	return t == SCTE35_SEG_PROVIDER_AD_END ||
	       t == SCTE35_SEG_DISTRIBUTOR_AD_END ||
	       t == SCTE35_SEG_PROVIDER_PO_END ||
	       t == SCTE35_SEG_DISTRIBUTOR_PO_END ||
	       t == SCTE35_SEG_BREAK_END;
}

int scte35_is_break_start(const struct scte35_section *s)
{
	if (!s)
		return 0;
	if (s->command_type == SCTE35_CMD_SPLICE_INSERT)
		return !s->insert.cancel && s->insert.out_of_network;
	for (size_t i = 0; i < s->seg_count; i++)
		if (!s->seg[i].cancel && seg_is_start(s->seg[i].type_id))
			return 1;
	return 0;
}

int scte35_is_break_end(const struct scte35_section *s)
{
	if (!s)
		return 0;
	if (s->command_type == SCTE35_CMD_SPLICE_INSERT)
		return !s->insert.cancel && !s->insert.out_of_network;
	for (size_t i = 0; i < s->seg_count; i++)
		if (!s->seg[i].cancel && seg_is_end(s->seg[i].type_id))
			return 1;
	return 0;
}

const char *scte35_command_name(uint8_t command_type)
{
	switch (command_type) {
	case SCTE35_CMD_SPLICE_NULL:
		return "splice_null";
	case SCTE35_CMD_SPLICE_INSERT:
		return "splice_insert";
	case SCTE35_CMD_TIME_SIGNAL:
		return "time_signal";
	case 0x04:
		return "splice_schedule";
	case 0x07:
		return "bandwidth_reservation";
	case 0xFF:
		return "private_command";
	default:
		return "unknown";
	}
}

const char *scte35_err_str(int err)
{
	switch (err) {
	case SCTE35_OK:
		return "ok";
	case SCTE35_ERR_INVAL:
		return "invalid argument or field";
	case SCTE35_ERR_NOSPACE:
		return "output buffer too small";
	case SCTE35_ERR_TRUNCATED:
		return "truncated section";
	case SCTE35_ERR_CRC:
		return "CRC mismatch";
	case SCTE35_ERR_UNSUPPORTED:
		return "unsupported (encrypted or unknown command)";
	default:
		return "unknown error";
	}
}

/* ---- base64 ------------------------------------------------------------- */

static const char b64[] =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

int scte35_base64_encode(const uint8_t *in, size_t len, char *out, size_t cap)
{
	size_t need = 4 * ((len + 2) / 3) + 1;
	size_t o = 0;

	if ((!in && len) || !out)
		return SCTE35_ERR_INVAL;
	if (cap < need)
		return SCTE35_ERR_NOSPACE;
	for (size_t i = 0; i < len; i += 3) {
		uint32_t v = (uint32_t)in[i] << 16;

		if (i + 1 < len)
			v |= (uint32_t)in[i + 1] << 8;
		if (i + 2 < len)
			v |= in[i + 2];
		out[o++] = b64[(v >> 18) & 63];
		out[o++] = b64[(v >> 12) & 63];
		out[o++] = i + 1 < len ? b64[(v >> 6) & 63] : '=';
		out[o++] = i + 2 < len ? b64[v & 63] : '=';
	}
	out[o] = '\0';
	return SCTE35_OK;
}

static int b64_val(char c)
{
	const char *p;

	if (c == '\0')
		return -1;
	p = strchr(b64, c);
	return p ? (int)(p - b64) : -1;
}

int scte35_base64_decode(const char *in, uint8_t *out, size_t cap, size_t *len)
{
	uint32_t acc = 0;
	int bits = 0;
	size_t o = 0;

	if (!in || !out || !len)
		return SCTE35_ERR_INVAL;
	for (; *in && *in != '='; in++) {
		int v = b64_val(*in);

		if (v < 0)
			return SCTE35_ERR_INVAL;
		acc = (acc << 6) | (uint32_t)v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			if (o >= cap)
				return SCTE35_ERR_NOSPACE;
			out[o++] = (uint8_t)(acc >> bits);
		}
	}
	*len = o;
	return SCTE35_OK;
}
