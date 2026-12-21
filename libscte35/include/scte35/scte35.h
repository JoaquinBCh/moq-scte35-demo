#ifndef SCTE35_SCTE35_H
#define SCTE35_SCTE35_H

/*
 * libscte35 -- encode and decode the SCTE 35 splice_info_section().
 *
 * Covers what the MOQ ad-insertion demos need: splice_null, splice_insert
 * (program splice only) and time_signal commands, plus segmentation
 * descriptors. Encryption is not supported (encrypted sections are refused
 * on decode). Everything is plain value types: no allocation, no globals,
 * safe to call from any thread.
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum scte35_err {
	SCTE35_OK = 0,
	SCTE35_ERR_INVAL,       /* bad argument or field out of range */
	SCTE35_ERR_NOSPACE,     /* output buffer too small */
	SCTE35_ERR_TRUNCATED,   /* input ends before the section does */
	SCTE35_ERR_CRC,         /* CRC_32 mismatch */
	SCTE35_ERR_UNSUPPORTED  /* valid but not handled (encryption, ...) */
};

enum scte35_command {
	SCTE35_CMD_SPLICE_NULL = 0x00,
	SCTE35_CMD_SPLICE_INSERT = 0x05,
	SCTE35_CMD_TIME_SIGNAL = 0x06
};

/* Segmentation type ids used by the demos (SCTE 35 table 23). */
enum scte35_seg_type {
	SCTE35_SEG_PROGRAM_START = 0x10,
	SCTE35_SEG_PROGRAM_END = 0x11,
	SCTE35_SEG_PROVIDER_AD_START = 0x30,
	SCTE35_SEG_PROVIDER_AD_END = 0x31,
	SCTE35_SEG_DISTRIBUTOR_AD_START = 0x32,
	SCTE35_SEG_DISTRIBUTOR_AD_END = 0x33,
	SCTE35_SEG_PROVIDER_PO_START = 0x34,
	SCTE35_SEG_PROVIDER_PO_END = 0x35,
	SCTE35_SEG_DISTRIBUTOR_PO_START = 0x36,
	SCTE35_SEG_DISTRIBUTOR_PO_END = 0x37,
	SCTE35_SEG_BREAK_START = 0x22,
	SCTE35_SEG_BREAK_END = 0x23
};

#define SCTE35_PTS_MASK      0x1FFFFFFFFULL  /* 33 bits */
#define SCTE35_DURATION_MASK 0xFFFFFFFFFFULL /* 40 bits (segmentation) */
#define SCTE35_MAX_SEGMENTS  4
#define SCTE35_MAX_UPID      64
#define SCTE35_MAX_SECTION   1024 /* enough for anything this lib writes */

/* PTS/duration ticks are 90 kHz throughout. */
#define SCTE35_TICKS_PER_SEC 90000ULL

struct scte35_splice_insert {
	uint32_t event_id;
	int cancel;             /* splice_event_cancel_indicator */
	int out_of_network;     /* 1 = leaving the network feed (break start) */
	int immediate;          /* splice_immediate_flag: no pts_time */
	int has_pts;            /* splice_time() time_specified_flag */
	uint64_t pts;           /* 33-bit pts_time */
	int has_duration;       /* break_duration() present */
	int auto_return;
	uint64_t duration;      /* 33-bit, 90 kHz */
	uint16_t unique_program_id;
	uint8_t avail_num;
	uint8_t avails_expected;
};

struct scte35_segmentation {
	uint32_t event_id;
	int cancel;
	int has_duration;
	uint64_t duration;      /* 40-bit, 90 kHz */
	uint8_t upid_type;
	uint8_t upid_len;
	uint8_t upid[SCTE35_MAX_UPID];
	uint8_t type_id;        /* enum scte35_seg_type */
	uint8_t segment_num;
	uint8_t segments_expected;
	uint8_t sub_segment_num;       /* only for the PO/break start types */
	uint8_t sub_segments_expected;
};

struct scte35_section {
	uint64_t pts_adjustment;        /* 33 bits */
	uint8_t command_type;           /* enum scte35_command */
	struct scte35_splice_insert insert;   /* SPLICE_INSERT */
	int time_signal_has_pts;              /* TIME_SIGNAL */
	uint64_t time_signal_pts;
	size_t seg_count;
	struct scte35_segmentation seg[SCTE35_MAX_SEGMENTS];
};

/* CRC-32/MPEG-2 (poly 0x04C11DB7, init 0xFFFFFFFF, no reflection). */
uint32_t scte35_crc32(const uint8_t *buf, size_t len);

/*
 * Serialize @s into @buf (capacity @cap). On success *@len is the section
 * size, CRC included. Unused fields of @s must be zero.
 */
int scte35_encode(const struct scte35_section *s, uint8_t *buf, size_t cap,
		  size_t *len);

/*
 * Parse one splice_info_section from @buf. @out is fully overwritten.
 * Unknown descriptors are skipped; unknown commands decode with only
 * command_type set. Returns SCTE35_ERR_CRC when the CRC does not match
 * (out is still filled, so a caller may choose to log and continue).
 */
int scte35_decode(const uint8_t *buf, size_t len, struct scte35_section *out);

/*
 * The PTS the section is about (splice_insert pts_time or time_signal
 * pts_time) plus pts_adjustment, modulo 2^33. Returns 0 when the section has
 * no PTS (immediate, cancel, splice_null), 1 otherwise.
 */
int scte35_effective_pts(const struct scte35_section *s, uint64_t *pts);

/*
 * Break duration in 90 kHz ticks: splice_insert break_duration, else the
 * first segmentation descriptor duration. Returns 0 when there is none.
 */
int scte35_break_duration(const struct scte35_section *s, uint64_t *ticks);

/* 1 when the section opens a break (out-of-network insert or an
 * ad/placement-opportunity/break start segmentation), 0 otherwise. */
int scte35_is_break_start(const struct scte35_section *s);

/* 1 when it closes one (in-network insert or an *_END segmentation). */
int scte35_is_break_end(const struct scte35_section *s);

const char *scte35_command_name(uint8_t command_type);
const char *scte35_err_str(int err);

/*
 * Human-readable JSON summary of @s (for logs and the demo UI), e.g.
 * {"command":"splice_insert","event_id":1,"out_of_network":true,...}.
 * Returns SCTE35_ERR_NOSPACE if @cap is too small.
 */
int scte35_to_json(const struct scte35_section *s, char *out, size_t cap);

/*
 * One MSF event timeline record carrying @section, as defined by
 * draft-wilaw-moq-scte35-event-timeline-00 section 4:
 *   {"m":<ms>,"data":{"scte35_payload":"<base64>"}}     index 'm'
 *   {"l":[<group>,<object>],"data":{...}}               index 'l'
 *   {"t":<unix ms>,"data":{...}}                        index 't'
 * For MSF-02 (@msf02 != 0) the index keys are upper case (M, L, T).
 */
enum scte35_index { SCTE35_INDEX_M, SCTE35_INDEX_L, SCTE35_INDEX_T };

int scte35_timeline_record(const uint8_t *section, size_t len,
			   enum scte35_index index, uint64_t a, uint64_t b,
			   int msf02, char *out, size_t cap);

/* Standard base64 with padding. @out gets a NUL-terminated string. */
int scte35_base64_encode(const uint8_t *in, size_t len, char *out,
			 size_t cap);
int scte35_base64_decode(const char *in, uint8_t *out, size_t cap,
			 size_t *len);

#ifdef __cplusplus
}
#endif

#endif /* SCTE35_SCTE35_H */
