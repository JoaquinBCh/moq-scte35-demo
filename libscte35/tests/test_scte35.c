/* Unit tests for libscte35. Plain asserts; exit status 0 = pass. */
#include "scte35/scte35.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;

#define CHECK(cond)                                                          \
	do {                                                                 \
		if (!(cond)) {                                               \
			fprintf(stderr, "%s:%d: CHECK(%s) failed\n",         \
				__FILE__, __LINE__, #cond);                  \
			failures++;                                          \
		}                                                            \
	} while (0)

static void test_crc_check_value(void)
{
	/* CRC-32/MPEG-2 catalogue check value. */
	CHECK(scte35_crc32((const uint8_t *)"123456789", 9) == 0x0376E6E7u);
}

static void test_base64(void)
{
	const uint8_t in[] = { 0xFC, 0x30, 0x11, 0x00, 0xFF };
	char s[16];
	uint8_t out[8];
	size_t len;

	CHECK(scte35_base64_encode(in, 5, s, sizeof(s)) == SCTE35_OK);
	CHECK(!strcmp(s, "/DARAP8="));
	CHECK(scte35_base64_decode(s, out, sizeof(out), &len) == SCTE35_OK);
	CHECK(len == 5 && !memcmp(in, out, 5));
	CHECK(scte35_base64_encode(in, 5, s, 8) == SCTE35_ERR_NOSPACE);
	CHECK(scte35_base64_decode("a$b", out, sizeof(out), &len) ==
	      SCTE35_ERR_INVAL);
}

static void roundtrip(const struct scte35_section *in,
		      struct scte35_section *out)
{
	uint8_t buf[SCTE35_MAX_SECTION];
	size_t len = 0;

	CHECK(scte35_encode(in, buf, sizeof(buf), &len) == SCTE35_OK);
	CHECK(scte35_decode(buf, len, out) == SCTE35_OK);
	/* Any flipped bit must break the CRC. */
	buf[len / 2] ^= 0x01;
	CHECK(scte35_decode(buf, len, out) != SCTE35_OK);
	buf[len / 2] ^= 0x01;
	CHECK(scte35_decode(buf, len, out) == SCTE35_OK);
}

static void test_splice_insert(void)
{
	struct scte35_section in = { 0 }, out;
	uint64_t v;

	in.command_type = SCTE35_CMD_SPLICE_INSERT;
	in.pts_adjustment = 1000;
	in.insert.event_id = 0xDEADBEEF;
	in.insert.out_of_network = 1;
	in.insert.has_pts = 1;
	in.insert.pts = SCTE35_PTS_MASK - 10; /* wraps with the adjustment */
	in.insert.has_duration = 1;
	in.insert.auto_return = 1;
	in.insert.duration = 30 * SCTE35_TICKS_PER_SEC;
	in.insert.unique_program_id = 0x1234;
	in.insert.avail_num = 2;
	in.insert.avails_expected = 3;
	roundtrip(&in, &out);

	CHECK(out.command_type == SCTE35_CMD_SPLICE_INSERT);
	CHECK(out.pts_adjustment == 1000);
	CHECK(out.insert.event_id == 0xDEADBEEF);
	CHECK(out.insert.out_of_network && !out.insert.immediate);
	CHECK(out.insert.has_pts && out.insert.pts == SCTE35_PTS_MASK - 10);
	CHECK(out.insert.has_duration && out.insert.auto_return);
	CHECK(out.insert.duration == 30 * SCTE35_TICKS_PER_SEC);
	CHECK(out.insert.unique_program_id == 0x1234);
	CHECK(out.insert.avail_num == 2 && out.insert.avails_expected == 3);
	CHECK(scte35_effective_pts(&out, &v) && v == 989);
	CHECK(scte35_break_duration(&out, &v) && v == 2700000);
	CHECK(scte35_is_break_start(&out) && !scte35_is_break_end(&out));
}

static void test_splice_insert_immediate_and_cancel(void)
{
	struct scte35_section in = { 0 }, out;
	uint64_t v;

	in.command_type = SCTE35_CMD_SPLICE_INSERT;
	in.insert.event_id = 7;
	in.insert.immediate = 1;
	roundtrip(&in, &out);
	CHECK(out.insert.immediate && !out.insert.has_pts);
	CHECK(!out.insert.out_of_network && scte35_is_break_end(&out));
	CHECK(!scte35_effective_pts(&out, &v));

	memset(&in, 0, sizeof(in));
	in.command_type = SCTE35_CMD_SPLICE_INSERT;
	in.insert.event_id = 8;
	in.insert.cancel = 1;
	roundtrip(&in, &out);
	CHECK(out.insert.cancel && out.insert.event_id == 8);
	CHECK(!scte35_is_break_start(&out) && !scte35_is_break_end(&out));

	in.insert.cancel = 0;
	in.insert.immediate = 1;
	in.insert.has_pts = 1;
	{
		uint8_t buf[64];
		size_t len;

		CHECK(scte35_encode(&in, buf, sizeof(buf), &len) ==
		      SCTE35_ERR_INVAL);
	}
}

static void test_time_signal_segmentation(void)
{
	struct scte35_section in = { 0 }, out;
	uint64_t v;

	in.command_type = SCTE35_CMD_TIME_SIGNAL;
	in.time_signal_has_pts = 1;
	in.time_signal_pts = 900000;
	in.seg_count = 2;
	in.seg[0].event_id = 42;
	in.seg[0].type_id = SCTE35_SEG_PROVIDER_PO_START;
	in.seg[0].has_duration = 1;
	in.seg[0].duration = 15 * SCTE35_TICKS_PER_SEC;
	in.seg[0].upid_type = 0x09; /* ADI */
	in.seg[0].upid_len = 4;
	memcpy(in.seg[0].upid, "AD01", 4);
	in.seg[0].segment_num = 1;
	in.seg[0].segments_expected = 1;
	in.seg[0].sub_segment_num = 1;
	in.seg[0].sub_segments_expected = 2;
	in.seg[1].event_id = 43;
	in.seg[1].cancel = 1;
	roundtrip(&in, &out);

	CHECK(out.command_type == SCTE35_CMD_TIME_SIGNAL);
	CHECK(out.time_signal_has_pts && out.time_signal_pts == 900000);
	CHECK(out.seg_count == 2);
	CHECK(out.seg[0].event_id == 42 && !out.seg[0].cancel);
	CHECK(out.seg[0].type_id == SCTE35_SEG_PROVIDER_PO_START);
	CHECK(out.seg[0].duration == 15 * SCTE35_TICKS_PER_SEC);
	CHECK(out.seg[0].upid_len == 4 && !memcmp(out.seg[0].upid, "AD01", 4));
	CHECK(out.seg[0].sub_segments_expected == 2);
	CHECK(out.seg[1].event_id == 43 && out.seg[1].cancel);
	CHECK(scte35_effective_pts(&out, &v) && v == 900000);
	CHECK(scte35_break_duration(&out, &v) && v == 1350000);
	CHECK(scte35_is_break_start(&out));
}

static void test_splice_null_and_errors(void)
{
	struct scte35_section in = { 0 }, out;
	uint8_t buf[64];
	size_t len;

	in.command_type = SCTE35_CMD_SPLICE_NULL;
	roundtrip(&in, &out);
	CHECK(out.command_type == SCTE35_CMD_SPLICE_NULL && !out.seg_count);

	CHECK(scte35_encode(&in, buf, 10, &len) == SCTE35_ERR_NOSPACE);
	CHECK(scte35_encode(&in, buf, sizeof(buf), &len) == SCTE35_OK);
	CHECK(scte35_decode(buf, len - 1, &out) == SCTE35_ERR_TRUNCATED);
	buf[0] = 0x00;
	CHECK(scte35_decode(buf, len, &out) == SCTE35_ERR_INVAL);
}

static void test_known_vector(void)
{
	/* SCTE 35 2022 section 14.1 sample: time_signal, placement
	 * opportunity start with an ADI-style UPID. */
	const char *b64 =
		"/DA0AAAAAAAA///wBQb+cr0AUAAeAhxDVUVJSAAAjn/PAAGlmbAICAAAAAAs"
		"oKGKNAIAmsnRfg==";
	uint8_t buf[SCTE35_MAX_SECTION];
	struct scte35_section s;
	size_t len;

	CHECK(scte35_base64_decode(b64, buf, sizeof(buf), &len) == SCTE35_OK);
	CHECK(scte35_decode(buf, len, &s) == SCTE35_OK);
	CHECK(s.command_type == SCTE35_CMD_TIME_SIGNAL);
	CHECK(s.time_signal_has_pts && s.time_signal_pts == 0x072BD0050ULL);
	CHECK(s.seg_count == 1);
	CHECK(s.seg[0].event_id == 0x4800008E);
	CHECK(s.seg[0].type_id == SCTE35_SEG_PROVIDER_PO_START);
	CHECK(s.seg[0].has_duration && s.seg[0].duration == 0x0001A599B0ULL);
}

static void test_timeline_record(void)
{
	const uint8_t sec[] = { 0xFC, 0x30, 0x11 };
	char out[256];

	CHECK(scte35_timeline_record(sec, 3, SCTE35_INDEX_M, 480500, 0, 0, out,
				     sizeof(out)) == SCTE35_OK);
	CHECK(!strcmp(out,
		      "{\"m\":480500,\"data\":{\"scte35_payload\":\"/DAR\"}}"));
	CHECK(scte35_timeline_record(sec, 3, SCTE35_INDEX_L, 15, 3, 1, out,
				     sizeof(out)) == SCTE35_OK);
	CHECK(!strcmp(out,
		      "{\"L\":[15,3],\"data\":{\"scte35_payload\":\"/DAR\"}}"));
	CHECK(scte35_timeline_record(sec, 3, SCTE35_INDEX_T, 1, 0, 0, out, 10) ==
	      SCTE35_ERR_NOSPACE);
}

int main(void)
{
	test_crc_check_value();
	test_base64();
	test_splice_insert();
	test_splice_insert_immediate_and_cancel();
	test_time_signal_segmentation();
	test_splice_null_and_errors();
	test_known_vector();
	test_timeline_record();
	if (failures) {
		fprintf(stderr, "%d check(s) failed\n", failures);
		return EXIT_FAILURE;
	}
	puts("libscte35: all tests passed");
	return EXIT_SUCCESS;
}
