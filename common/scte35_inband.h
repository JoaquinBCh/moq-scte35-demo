#ifndef ADS_SCTE35_INBAND_H
#define ADS_SCTE35_INBAND_H

/*
 * Find (and, for SEI, build) SCTE-35 splice_info_sections carried in-band
 * in media objects:
 *   - H.264 SEI user_data_unregistered with the demo UUID
 *     8aa64759-3a48-4612-a1cf-2954bc03b4b5 (flow 1, LOC objects);
 *   - CMAF emsg boxes with scheme urn:scte:scte35:2013:bin.
 * Pure functions over borrowed bytes; no allocation.
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ADS_SCTE35_MAX 1024

struct ads_scte35_found {
	uint8_t section[ADS_SCTE35_MAX];
	size_t len;
	/* emsg only: timing as declared by the box. */
	int has_emsg_time;
	uint32_t timescale;
	uint64_t presentation_time;
	uint32_t event_duration;
	uint32_t id;
};

extern const uint8_t ads_scte35_sei_uuid[16];

/*
 * Scan a length-prefixed H.264 access unit (@length_size 1..4) for the
 * first SEI carrying a SCTE-35 section. Returns 1 when found, 0 if not.
 */
int ads_scte35_find_sei(const uint8_t *au, size_t len, int length_size,
			 struct ads_scte35_found *out);

/* Scan the top-level boxes of a CMAF chunk for a SCTE-35 emsg (v0 or v1).
 * Returns 1 when found, 0 if not. */
int ads_scte35_find_emsg(const uint8_t *chunk, size_t len,
			  struct ads_scte35_found *out);

/*
 * Build the SEI NAL unit (header byte included, no length prefix or start
 * code) that carries @section the way ads_scte35_find_sei() reads it:
 * user_data_unregistered with the demo UUID, emulation prevention applied.
 * Writes at most @cap bytes to @out and the size to *@out_len. Returns 0,
 * or -1 when @section is empty or too long, or @out too small.
 */
int ads_scte35_build_sei(const uint8_t *section, size_t len, uint8_t *out,
			  size_t cap, size_t *out_len);

/* NAL length size from an avcC record, 4 when @cfg is not one. */
int ads_avcc_length_size(const uint8_t *cfg, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* ADS_SCTE35_INBAND_H */
