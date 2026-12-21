/*
 * scte35 -- command-line front end of libscte35, for scripts and demos.
 *
 *   scte35 encode insert [--id N] [--in] [--immediate | --pts-ms MS]
 *                        [--duration-ms MS] [--auto-return]
 *   scte35 encode time_signal [--pts-ms MS] [--seg-type T] [--id N]
 *                             [--duration-ms MS]
 *   scte35 encode null
 *   scte35 decode BASE64
 *   scte35 record (--m MS | --l GROUP,OBJECT | --t UNIXMS) [--msf02] BASE64
 *
 * encode prints the section as base64; decode prints a JSON summary;
 * record prints one MSF event timeline record.
 */
#include "scte35/scte35.h"

#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int parse_u64(const char *s, uint64_t *v)
{
	char *end;

	errno = 0;
	*v = strtoull(s, &end, 0);
	return (errno || end == s || *end) ? -1 : 0;
}

static int usage(void)
{
	fprintf(stderr,
		"usage:\n"
		"  scte35 encode insert [--id N] [--in] [--immediate | --pts-ms MS]\n"
		"                       [--duration-ms MS] [--auto-return]\n"
		"  scte35 encode time_signal [--pts-ms MS] [--seg-type T] [--id N]\n"
		"                            [--duration-ms MS]\n"
		"  scte35 encode null\n"
		"  scte35 decode BASE64\n"
		"  scte35 record (--m MS | --l G,O | --t UNIXMS) [--msf02] BASE64\n");
	return 2;
}

struct enc_opts {
	uint64_t id;
	int in;
	int immediate;
	int has_pts;
	uint64_t pts_ms;
	int has_duration;
	uint64_t duration_ms;
	int auto_return;
	uint64_t seg_type;
};

static int parse_enc_opts(int argc, char **argv, struct enc_opts *o)
{
	for (int i = 0; i < argc; i++) {
		const char *a = argv[i];
		const char *v = i + 1 < argc ? argv[i + 1] : NULL;

		if (!strcmp(a, "--in")) {
			o->in = 1;
		} else if (!strcmp(a, "--immediate")) {
			o->immediate = 1;
		} else if (!strcmp(a, "--auto-return")) {
			o->auto_return = 1;
		} else if (v && !strcmp(a, "--id")) {
			if (parse_u64(v, &o->id))
				return -1;
			i++;
		} else if (v && !strcmp(a, "--pts-ms")) {
			if (parse_u64(v, &o->pts_ms))
				return -1;
			o->has_pts = 1;
			i++;
		} else if (v && !strcmp(a, "--duration-ms")) {
			if (parse_u64(v, &o->duration_ms))
				return -1;
			o->has_duration = 1;
			i++;
		} else if (v && !strcmp(a, "--seg-type")) {
			if (parse_u64(v, &o->seg_type) || o->seg_type > 255)
				return -1;
			i++;
		} else {
			return -1;
		}
	}
	return 0;
}

static void build(const char *kind, const struct enc_opts *o,
		  struct scte35_section *s)
{
	memset(s, 0, sizeof(*s));
	if (!strcmp(kind, "insert")) {
		s->command_type = SCTE35_CMD_SPLICE_INSERT;
		s->insert.event_id = (uint32_t)o->id;
		s->insert.out_of_network = !o->in;
		s->insert.immediate = o->immediate || !o->has_pts;
		s->insert.has_pts = !s->insert.immediate;
		s->insert.pts = o->pts_ms * 90;
		s->insert.has_duration = o->has_duration;
		s->insert.duration = o->duration_ms * 90;
		s->insert.auto_return = o->auto_return;
		s->insert.unique_program_id = 1;
		s->insert.avail_num = 1;
		s->insert.avails_expected = 1;
	} else if (!strcmp(kind, "time_signal")) {
		s->command_type = SCTE35_CMD_TIME_SIGNAL;
		s->time_signal_has_pts = o->has_pts;
		s->time_signal_pts = o->pts_ms * 90;
		s->seg_count = 1;
		s->seg[0].event_id = (uint32_t)o->id;
		s->seg[0].type_id = o->seg_type ? (uint8_t)o->seg_type
				    : SCTE35_SEG_PROVIDER_PO_START;
		s->seg[0].has_duration = o->has_duration;
		s->seg[0].duration = o->duration_ms * 90;
		s->seg[0].segment_num = 1;
		s->seg[0].segments_expected = 1;
	} else {
		s->command_type = SCTE35_CMD_SPLICE_NULL;
	}
}

static int cmd_encode(int argc, char **argv)
{
	struct enc_opts o = { 0 };
	struct scte35_section s;
	uint8_t buf[SCTE35_MAX_SECTION];
	char b64[2 * SCTE35_MAX_SECTION];
	size_t len;
	int ret;

	if (argc < 1)
		return usage();
	if (strcmp(argv[0], "insert") && strcmp(argv[0], "time_signal") &&
	    strcmp(argv[0], "null"))
		return usage();
	if (parse_enc_opts(argc - 1, argv + 1, &o))
		return usage();
	build(argv[0], &o, &s);

	ret = scte35_encode(&s, buf, sizeof(buf), &len);
	if (ret == SCTE35_OK)
		ret = scte35_base64_encode(buf, len, b64, sizeof(b64));
	if (ret != SCTE35_OK) {
		fprintf(stderr, "encode: %s\n", scte35_err_str(ret));
		return 1;
	}
	puts(b64);
	return 0;
}

static int load_b64(const char *in, uint8_t *buf, size_t cap, size_t *len)
{
	int ret = scte35_base64_decode(in, buf, cap, len);

	if (ret != SCTE35_OK)
		fprintf(stderr, "base64: %s\n", scte35_err_str(ret));
	return ret;
}

static int cmd_decode(int argc, char **argv)
{
	struct scte35_section s;
	uint8_t buf[SCTE35_MAX_SECTION];
	char json[4096];
	size_t len;
	int ret;

	if (argc != 1)
		return usage();
	if (load_b64(argv[0], buf, sizeof(buf), &len))
		return 1;
	ret = scte35_decode(buf, len, &s);
	if (ret != SCTE35_OK && ret != SCTE35_ERR_CRC) {
		fprintf(stderr, "decode: %s\n", scte35_err_str(ret));
		return 1;
	}
	if (scte35_to_json(&s, json, sizeof(json)) != SCTE35_OK)
		return 1;
	puts(json);
	if (ret == SCTE35_ERR_CRC) {
		fprintf(stderr, "decode: %s\n", scte35_err_str(ret));
		return 3;
	}
	return 0;
}

static int cmd_record(int argc, char **argv)
{
	enum scte35_index idx = SCTE35_INDEX_M;
	uint64_t a = 0, b = 0;
	int have_idx = 0, msf02 = 0;
	const char *payload = NULL;
	uint8_t buf[SCTE35_MAX_SECTION];
	char out[4096];
	size_t len;

	for (int i = 0; i < argc; i++) {
		const char *v = i + 1 < argc ? argv[i + 1] : NULL;

		if (!strcmp(argv[i], "--msf02")) {
			msf02 = 1;
		} else if (v && (!strcmp(argv[i], "--m") ||
				 !strcmp(argv[i], "--t"))) {
			idx = argv[i][2] == 'm' ? SCTE35_INDEX_M : SCTE35_INDEX_T;
			if (parse_u64(v, &a))
				return usage();
			have_idx = 1;
			i++;
		} else if (v && !strcmp(argv[i], "--l")) {
			if (sscanf(v, "%" SCNu64 ",%" SCNu64, &a, &b) != 2)
				return usage();
			idx = SCTE35_INDEX_L;
			have_idx = 1;
			i++;
		} else if (!payload) {
			payload = argv[i];
		} else {
			return usage();
		}
	}
	if (!have_idx || !payload)
		return usage();
	if (load_b64(payload, buf, sizeof(buf), &len))
		return 1;
	if (scte35_timeline_record(buf, len, idx, a, b, msf02, out,
				   sizeof(out)) != SCTE35_OK)
		return 1;
	puts(out);
	return 0;
}

int main(int argc, char **argv)
{
	if (argc < 2)
		return usage();
	if (!strcmp(argv[1], "encode"))
		return cmd_encode(argc - 2, argv + 2);
	if (!strcmp(argv[1], "decode"))
		return cmd_decode(argc - 2, argv + 2);
	if (!strcmp(argv[1], "record"))
		return cmd_record(argc - 2, argv + 2);
	return usage();
}
