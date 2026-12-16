/* PG17 experiment: cache one decoded frame per SQL call site. Always compare
 * the complete current input, not just a caller-supplied identifier. */
#include "postgres.h"
#include "fmgr.h"
#include "varatt.h"
#include "utils/builtins.h"
#include "utils/fmgrprotos.h"
#include "utils/memutils.h"
#include "mb/pg_wchar.h"
#include <zstd.h>

PG_MODULE_MAGIC;
typedef struct {
    bytea *packed;
    bytea *decoded;
    char digest[32];
} Verified;

static void check_digest(bytea *bytes, const char *digest) {
    bytea *hash = DatumGetByteaP(
        DirectFunctionCall1(sha256_bytea, PointerGetDatum(bytes)));
    if (memcmp(VARDATA(hash), digest, 32) != 0)
        ereport(ERROR, (errmsg("journal verification failed")));
    pfree(hash);
}

PG_FUNCTION_INFO_V1(lab_cached_line);
Datum lab_cached_line(PG_FUNCTION_ARGS) {
    bytea *packed = PG_GETARG_BYTEA_P(0);
    int32 len = VARSIZE(packed) - VARHDRSZ;
    int32 size = PG_GETARG_INT32(1);
    bytea *digest = PG_GETARG_BYTEA_P(2);
    int32 line = PG_GETARG_INT32(3);
    Verified *v = fcinfo->flinfo->fn_extra;
    const char *start, *end, *nl;
    if (size < 1 || size > 16777216 || len > size || line < 0 || line >= size ||
        VARSIZE(digest) != VARHDRSZ + 32)
        ereport(ERROR, (errmsg("invalid journal reference")));
    if (!v || VARSIZE(v->packed) != VARSIZE(packed) ||
        VARSIZE(v->decoded) != VARHDRSZ + size ||
        memcmp(v->digest, VARDATA(digest), 32) != 0 ||
        memcmp(VARDATA(v->packed), VARDATA(packed), len) != 0) {
        bytea *decoded = packed;
        MemoryContext ctx = fcinfo->flinfo->fn_mcxt;
        if (len != size) {
            bytea *frame;
            const unsigned char *p = (const unsigned char *)VARDATA(packed);
            if (len <= 48 || memcmp(p, "KOED:ZSTD:1", 12) != 0 ||
                (((uint32)p[12] << 24) | ((uint32)p[13] << 16) |
                 ((uint32)p[14] << 8) | p[15]) != (uint32)size)
                ereport(ERROR, (errmsg("invalid journal header")));
            frame = (bytea *)cstring_to_text_with_len((const char *)p + 48,
                                                      len - 48);
            check_digest(frame, (const char *)p + 16);
            decoded = palloc(VARHDRSZ + size);
            SET_VARSIZE(decoded, VARHDRSZ + size);
            if (ZSTD_decompress(VARDATA(decoded), size, p + 48, len - 48) !=
                (size_t)size)
                ereport(ERROR, (errmsg("invalid journal frame")));
        }
        check_digest(decoded, VARDATA(digest));
        pg_verify_mbstr(GetDatabaseEncoding(), VARDATA(decoded), size, false);
        if (v) {
            fcinfo->flinfo->fn_extra = NULL;
            pfree(v->packed);
            pfree(v->decoded);
        } else
            v = MemoryContextAlloc(ctx, sizeof(Verified));
        v->packed = MemoryContextAlloc(ctx, VARSIZE(packed));
        v->decoded = MemoryContextAlloc(ctx, VARSIZE(decoded));
        memcpy(v->packed, packed, VARSIZE(packed));
        memcpy(v->decoded, decoded, VARSIZE(decoded));
        memcpy(v->digest, VARDATA(digest), 32);
        fcinfo->flinfo->fn_extra = v;
    }
    start = VARDATA(v->decoded);
    end = start + size;
    for (int i = 0; i < line; i++) {
        nl = memchr(start, '\n', end - start);
        if (!nl)
            ereport(ERROR, (errmsg("missing journal line")));
        start = nl + 1;
    }
    nl = memchr(start, '\n', end - start);
    if (!nl)
        nl = end;
    PG_RETURN_TEXT_P(cstring_to_text_with_len(start, nl - start));
}
