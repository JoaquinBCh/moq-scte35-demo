#include "scte35_inband.h"

#include <string.h>

#define NAL_SEI              6
#define SEI_USER_DATA_UNREG  5
#define EMSG_SCHEME          "urn:scte:scte35:2013:bin"

const uint8_t ads_scte35_sei_uuid[16] = {
	0x8a, 0xa6, 0x47, 0x59, 0x3a, 0x48, 0x46, 0x12,
	0xa1, 0xcf, 0x29, 0x54, 0xbc, 0x03, 0xb4, 0xb5,
};

static uint32_t rb32(const uint8_t *p)
{
	return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 |
	       (uint32_t)p[2] << 8 | p[3];
}

static uint64_t rb64(const uint8_t *p)
{
	return (uint64_t)rb32(p) << 32 | rb32(p + 4);
}

int ads_avcc_length_size(const uint8_t *cfg, size_t len)
{
	if (cfg && len > 4 && cfg[0] == 1)
		return (cfg[4] & 3) + 1;
	return 4;
}

/* NAL payload -> RBSP: drop emulation prevention bytes. */
static size_t unescape(const uint8_t *in, size_t len, uint8_t *out,
		       size_t cap)
{
	size_t o = 0;
	int zeros = 0;

	for (size_t i = 0; i < len && o < cap; i++) {
		if (zeros >= 2 && in[i] == 3) {
			zeros = 0;
			continue;
		}
		out[o++] = in[i];
		zeros = in[i] ? 0 : zeros + 1;
	}
	return o;
}

/* Walk the SEI messages of one RBSP looking for our user data. */
static int scan_sei_rbsp(const uint8_t *p, size_t len,
			 struct ads_scte35_found *out)
{
	size_t pos = 0;

	while (pos < len && p[pos] != 0x80) {
		size_t type = 0, size = 0;

		while (pos < len && p[pos] == 0xFF)
			type += p[pos++];
		if (pos >= len)
			return 0;
		type += p[pos++];
		while (pos < len && p[pos] == 0xFF)
			size += p[pos++];
		if (pos >= len)
			return 0;
		size += p[pos++];
		if (size > len - pos)
			return 0;
		if (type == SEI_USER_DATA_UNREG && size > 16 &&
		    !memcmp(p + pos, ads_scte35_sei_uuid, 16) &&
		    size - 16 <= ADS_SCTE35_MAX) {
			memset(out, 0, sizeof(*out));
			memcpy(out->section, p + pos + 16, size - 16);
			out->len = size - 16;
			return 1;
		}
		pos += size;
	}
	return 0;
}

int ads_scte35_find_sei(const uint8_t *au, size_t len, int length_size,
			 struct ads_scte35_found *out)
{
	uint8_t rbsp[ADS_SCTE35_MAX + 64];
	size_t pos = 0;

	if (!au || !out || length_size < 1 || length_size > 4)
		return 0;
	while (pos + (size_t)length_size < len) {
		size_t nal_len = 0;
		const uint8_t *nal;

		for (int i = 0; i < length_size; i++)
			nal_len = (nal_len << 8) | au[pos + i];
		pos += (size_t)length_size;
		if (nal_len == 0 || nal_len > len - pos)
			return 0;
		nal = au + pos;
		if ((nal[0] & 0x1F) == NAL_SEI) {
			size_t n = unescape(nal + 1, nal_len - 1, rbsp,
					    sizeof(rbsp));

			if (scan_sei_rbsp(rbsp, n, out))
				return 1;
		}
		pos += nal_len;
	}
	return 0;
}

/* Parse one emsg payload (after the box header). */
static int parse_emsg(const uint8_t *p, size_t len,
		      struct ads_scte35_found *out)
{
	const uint8_t *end = p + len, *scheme, *value;
	uint32_t version, timescale, duration, id;
	uint64_t pt;

	if (len < 4)
		return 0;
	version = p[0];
	p += 4;
	if (version == 1) {
		if (end - p < 20)
			return 0;
		timescale = rb32(p);
		pt = rb64(p + 4);
		duration = rb32(p + 12);
		id = rb32(p + 16);
		p += 20;
		scheme = p;
		p = memchr(p, 0, (size_t)(end - p));
		if (!p)
			return 0;
		value = ++p;
		p = memchr(p, 0, (size_t)(end - p));
		if (!p)
			return 0;
		p++;
	} else if (version == 0) {
		scheme = p;
		p = memchr(p, 0, (size_t)(end - p));
		if (!p)
			return 0;
		value = ++p;
		p = memchr(p, 0, (size_t)(end - p));
		if (!p || end - ++p < 16)
			return 0;
		timescale = rb32(p);
		pt = rb32(p + 4);  /* presentation_time_delta */
		duration = rb32(p + 8);
		id = rb32(p + 12);
		p += 16;
	} else {
		return 0;
	}
	(void)value;
	if (strcmp((const char *)scheme, EMSG_SCHEME) ||
	    (size_t)(end - p) > ADS_SCTE35_MAX)
		return 0;
	memset(out, 0, sizeof(*out));
	memcpy(out->section, p, (size_t)(end - p));
	out->len = (size_t)(end - p);
	out->has_emsg_time = version == 1;
	out->timescale = timescale;
	out->presentation_time = pt;
	out->event_duration = duration;
	out->id = id;
	return 1;
}

int ads_scte35_find_emsg(const uint8_t *chunk, size_t len,
			  struct ads_scte35_found *out)
{
	size_t pos = 0;

	if (!chunk || !out)
		return 0;
	while (pos + 8 <= len) {
		size_t size = rb32(chunk + pos);

		if (size < 8 || size > len - pos)
			return 0;
		if (!memcmp(chunk + pos + 4, "emsg", 4) &&
		    parse_emsg(chunk + pos + 8, size - 8, out))
			return 1;
		if (!memcmp(chunk + pos + 4, "moof", 4))
			return 0;   /* emsg only precedes the moof */
		pos += size;
	}
	return 0;
}

/* RBSP -> NAL payload: add emulation prevention bytes (H.264 7.4.1). */
static int escape(const uint8_t *in, size_t len, uint8_t *out, size_t cap,
		  size_t *out_len)
{
	size_t o = 0;
	int zeros = 0;

	for (size_t i = 0; i < len; i++) {
		if (zeros >= 2 && in[i] <= 3) {
			if (o == cap)
				return -1;
			out[o++] = 3;
			zeros = 0;
		}
		if (o == cap)
			return -1;
		out[o++] = in[i];
		zeros = in[i] ? 0 : zeros + 1;
	}
	*out_len = o;
	return 0;
}

int ads_scte35_build_sei(const uint8_t *section, size_t len, uint8_t *out,
			  size_t cap, size_t *out_len)
{
	uint8_t rbsp[ADS_SCTE35_MAX + 32];
	size_t payload = sizeof(ads_scte35_sei_uuid) + len;
	size_t n = 0;
	size_t esc;

	if (!section || !len || len > ADS_SCTE35_MAX || !out || cap < 1)
		return -1;
	rbsp[n++] = SEI_USER_DATA_UNREG;
	for (size_t left = payload; ; left -= 255) {
		rbsp[n++] = left >= 255 ? 255 : (uint8_t)left;
		if (left < 255)
			break;
	}
	memcpy(rbsp + n, ads_scte35_sei_uuid, sizeof(ads_scte35_sei_uuid));
	memcpy(rbsp + n + sizeof(ads_scte35_sei_uuid), section, len);
	n += payload;
	rbsp[n++] = 0x80;               /* rbsp_trailing_bits */

	out[0] = NAL_SEI;               /* forbidden 0, nal_ref_idc 0 */
	if (escape(rbsp, n, out + 1, cap - 1, &esc))
		return -1;
	*out_len = 1 + esc;
	return 0;
}
