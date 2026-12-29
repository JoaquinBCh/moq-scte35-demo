/*
 * record_sig -- the signature of an ad creative signaling record
 * (draft-riedl-moq-ad-creative-signaling, 4.5): a JWS in the Compact
 * Serialization with a detached, unencoded payload (RFC 7797), Ed25519. The
 * payload is the record in canonical form (RFC 8785), without its "sig".
 */
#ifndef ADS_RECORD_SIG_H
#define ADS_RECORD_SIG_H

#include <stddef.h>
#include <stdint.h>

/* Longest signature, with a kid of ADS_KID_MAX characters. */
#define ADS_SIG_MAX 512
#define ADS_KID_MAX 96

struct ads_signer;

/*
 * Load the Ed25519 private key of the PEM file @path. @kid names it in the
 * key set that the player holds: letters, digits, '-', '_' and '.' only.
 * Returns NULL, with a message on stderr, on failure. Free the signer with
 * ads_signer_free().
 */
struct ads_signer *ads_signer_open(const char *path, const char *kid);

void ads_signer_free(struct ads_signer *s);

/*
 * Sign the @len bytes of @canonical at time @iat (seconds since the epoch)
 * and write the "sig" value to @out, NUL-terminated. Returns 0, or -1 when
 * it does not fit in @cap or the signature fails.
 */
int ads_sign_record(const struct ads_signer *s, const char *canonical,
		    size_t len, int64_t iat, char *out, size_t cap);

#endif
