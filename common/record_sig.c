/* See record_sig.h. */
#include "record_sig.h"

#include <openssl/evp.h>
#include <openssl/pem.h>

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ED25519_SIG_LEN 64

struct ads_signer {
	EVP_PKEY *key;
	char kid[ADS_KID_MAX + 1];
};

/* base64url without padding (RFC 7515, 2). Returns the length written, or
 * 0 when @out is too small. */
static size_t base64url(const uint8_t *in, size_t len, char *out, size_t cap)
{
	static const char set[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
				  "abcdefghijklmnopqrstuvwxyz0123456789-_";
	size_t n = 0;

	if (cap < (len * 4 + 2) / 3 + 1)
		return 0;
	for (size_t i = 0; i < len; i += 3) {
		size_t left = len - i;
		uint32_t v = (uint32_t)in[i] << 16;

		if (left > 1)
			v |= (uint32_t)in[i + 1] << 8;
		if (left > 2)
			v |= in[i + 2];
		out[n++] = set[v >> 18 & 63];
		out[n++] = set[v >> 12 & 63];
		if (left > 1)
			out[n++] = set[v >> 6 & 63];
		if (left > 2)
			out[n++] = set[v & 63];
	}
	out[n] = '\0';
	return n;
}

static int kid_ok(const char *kid)
{
	size_t len = strlen(kid);

	return len > 0 && len <= ADS_KID_MAX &&
	       strspn(kid, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
			   "abcdefghijklmnopqrstuvwxyz0123456789-_.") == len;
}

struct ads_signer *ads_signer_open(const char *path, const char *kid)
{
	struct ads_signer *s = NULL;
	EVP_PKEY *key = NULL;
	FILE *f;

	if (!kid_ok(kid)) {
		fprintf(stderr, "bad key id %s\n", kid);
		return NULL;
	}
	f = fopen(path, "r");
	if (!f) {
		perror(path);
		return NULL;
	}
	key = PEM_read_PrivateKey(f, NULL, NULL, NULL);
	fclose(f);
	if (!key || EVP_PKEY_get_base_id(key) != EVP_PKEY_ED25519) {
		fprintf(stderr, "%s: not an Ed25519 private key\n", path);
		goto err;
	}
	s = calloc(1, sizeof(*s));
	if (!s)
		goto err;
	s->key = key;
	memcpy(s->kid, kid, strlen(kid));
	return s;
err:
	EVP_PKEY_free(key);
	return NULL;
}

void ads_signer_free(struct ads_signer *s)
{
	if (!s)
		return;
	EVP_PKEY_free(s->key);
	free(s);
}

int ads_sign_record(const struct ads_signer *s, const char *canonical,
		    size_t len, int64_t iat, char *out, size_t cap)
{
	char header[ADS_KID_MAX + 96];
	uint8_t sig[ED25519_SIG_LEN];
	size_t sig_len = sizeof(sig), hlen;
	EVP_MD_CTX *ctx = NULL;
	char *input = NULL;
	int ret = -1;
	int n;

	n = snprintf(header, sizeof(header),
		     "{\"alg\":\"EdDSA\",\"kid\":\"%s\",\"b64\":false,"
		     "\"crit\":[\"b64\"],\"iat\":%" PRId64 "}", s->kid, iat);
	if (n < 0 || (size_t)n >= sizeof(header))
		return -1;
	hlen = base64url((const uint8_t *)header, (size_t)n, out, cap);
	if (!hlen || hlen + 3 > cap)
		return -1;

	/* The signing input: BASE64URL(header) "." payload. */
	input = malloc(hlen + 1 + len);
	ctx = EVP_MD_CTX_new();
	if (!input || !ctx)
		goto out;
	memcpy(input, out, hlen);
	input[hlen] = '.';
	memcpy(input + hlen + 1, canonical, len);
	if (EVP_DigestSignInit(ctx, NULL, NULL, NULL, s->key) != 1 ||
	    EVP_DigestSign(ctx, sig, &sig_len, (const uint8_t *)input,
			   hlen + 1 + len) != 1)
		goto out;
	out[hlen] = '.';
	out[hlen + 1] = '.';
	if (base64url(sig, sig_len, out + hlen + 2, cap - hlen - 2))
		ret = 0;
out:
	EVP_MD_CTX_free(ctx);
	free(input);
	return ret;
}
