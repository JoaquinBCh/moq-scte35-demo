/*
 * ad_signal -- the record that announces an ad break to the player: ad
 * creative signaling over an MSF event timeline
 * (draft-riedl-moq-ad-creative-signaling-02). One signed record per break,
 * a SVTA 2053 Version 2 "pod" envelope: the ads with their slots, and the
 * tracking requests the player makes for each.
 *
 * In SSAI a Slot describes media that is already in the stream. In SGAI it
 * also says where the ad is: its "media" member (a SVTA 2053 MediaReference)
 * holds the MSF URL of the ad's catalog (draft-ietf-moq-msf-02, 11.1), such
 * as moqt://relay.example/moq-relay#msf:ads-ads-ad2--catalog.
 */
#ifndef ADS_AD_SIGNAL_H
#define ADS_AD_SIGNAL_H

#include "record_sig.h"

#include <stddef.h>
#include <stdint.h>

#define ADS_SIGNAL_TRACK      "ad-creative"
#define ADS_SIGNAL_EVENT_TYPE "urn:svta:advertising-wg:ad-creative-signaling"
#define ADS_POD_SLOTS 8
#define ADS_RECORD_MAX 16384
#define ADS_CAP_LEN 16

/* The last part of a tracking URL, BASE/c/CAPABILITY/EVENT. The capability
 * is random, one per break and slot: it says nothing about the ad to who
 * reads the track, and it is worth nothing once the break is over. */
struct ads_capability {
	char hex[ADS_CAP_LEN + 1];
};

struct ads_slot {
	const char *ad;                 /* creative, and the last namespace part */
	int64_t start_us;               /* from the start of the break */
	int64_t duration_us;            /* on air */
	int64_t creative_us;            /* the whole creative: longer when cut */
	struct ads_capability cap;
};

struct ads_pod {
	int64_t splice_us;              /* the splice point, on the media clock */
	int64_t duration_us;
	struct ads_slot slots[ADS_POD_SLOTS];
	size_t nslots;
	struct ads_capability cap;      /* podStart, podEnd */
};

struct ads_signal_cfg {
	/* SGAI: where a player finds the ads, moqt://, and their namespaces,
	 * PREFIX/AD. Both NULL in SSAI: the ads are in the stream. */
	const char *relay;
	const char *ns_prefix;
	const char *click_through;      /* https page a click opens */
	const char *beacons;            /* tracking URLs: https://HOST[/PATH] */
	const struct ads_signer *signer;
};

/* Whether the URLs and names of @cfg can go in a record as they are; says
 * on stderr which one cannot. Checked once, at start. */
int ads_signal_cfg_ok(const struct ads_signal_cfg *cfg);

/* Whether @name can go in a record and in an MSF URL with no escapes. */
int ads_signal_name_ok(const char *name);

/* Give the pod and each of its slots a capability. Returns 0 or -1. */
int ads_pod_new_capabilities(struct ads_pod *pod);

/*
 * Write the signed record of @pod to @out, NUL-terminated. @iat is the
 * signing time, seconds since the epoch. Returns its length, or 0 when it
 * does not fit in @cap or cannot be signed.
 */
size_t ads_pod_record(const struct ads_pod *pod,
		      const struct ads_signal_cfg *cfg, int64_t iat,
		      char *out, size_t cap);

typedef void (*ads_event_fn)(void *arg, const struct ads_capability *cap,
			     const char *type);

/*
 * Call @fn for each event of @pod that has a time, after @from_us and up to
 * @to_us from the start of the break: podStart first, podEnd last. It is what
 * a server that plays the ads itself has aired between two moments.
 */
void ads_pod_events(const struct ads_pod *pod, int64_t from_us, int64_t to_us,
		    ads_event_fn fn, void *arg);

#endif
