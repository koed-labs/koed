/* Disposable PG17 experiment only. Keep PostgreSQL's canonical JSONB text,
 * including numeric precision. No external file or dictionary dependencies. */
#include "postgres.h"
#include "fmgr.h"
#include "utils/builtins.h"
#include "utils/jsonb.h"
#include <zstd.h>

PG_MODULE_MAGIC;

#ifdef LAB_DICT
extern const unsigned char _binary_shapes_start[], _binary_shapes_end[];
static ZSTD_CDict *enc;
static ZSTD_DDict *dec;
static ZSTD_CCtx *writer;
static ZSTD_DCtx *reader;

/* One fixed, generated structural dictionary per backend, never user data. */
static void init_codec(void) {
    size_t n = _binary_shapes_end - _binary_shapes_start;
    if (!enc)
        enc = ZSTD_createCDict(_binary_shapes_start, n, 3);
    if (!dec)
        dec = ZSTD_createDDict(_binary_shapes_start, n);
    if (!writer)
        writer = ZSTD_createCCtx();
    if (!reader)
        reader = ZSTD_createDCtx();
    if (!enc || !dec || !writer || !reader)
        ereport(ERROR, (errmsg("lab dictionary setup failed")));
}
#endif

static bytea *pack_string(const char *src) {
    size_t size = strlen(src);
    bytea *out;
    size_t written;
    if (size > 64 * 1024 * 1024)
        ereport(ERROR, (errmsg("lab JSON limit exceeded")));
    out = palloc(VARHDRSZ + 1 + ZSTD_compressBound(size));
#ifdef LAB_DICT
    init_codec();
    written = ZSTD_compress_usingCDict(
        writer, VARDATA(out) + 1, ZSTD_compressBound(size), src, size, enc);
#else
    written =
        ZSTD_compress(VARDATA(out) + 1, ZSTD_compressBound(size), src, size, 3);
#endif
    if (ZSTD_isError(written))
        ereport(ERROR, (errmsg("lab compression failed")));
    VARDATA(out)[0] = written < size;
    if (written >= size) {
        memcpy(VARDATA(out) + 1, src, size);
        written = size;
    }
    SET_VARSIZE(out, VARHDRSZ + 1 + written);
    return out;
}

static bytea *pack_json(Datum json) {
    char *src = DatumGetCString(DirectFunctionCall1(jsonb_out, json));
    bytea *out = pack_string(src);
    pfree(src);
    return out;
}

PG_FUNCTION_INFO_V1(lab_string_in);
Datum lab_string_in(PG_FUNCTION_ARGS) {
    PG_RETURN_BYTEA_P(pack_string(PG_GETARG_CSTRING(0)));
}

static char *unpack_json(bytea *value) {
    const char *data = VARDATA_ANY(value);
    size_t n = VARSIZE_ANY_EXHDR(value);
    unsigned long long size;
    char *text;
    if (!n || (data[0] != 0 && data[0] != 1))
        ereport(ERROR, (errmsg("invalid lab encoding")));
    if (!data[0])
        return pnstrdup(data + 1, n - 1);
    size = ZSTD_getFrameContentSize(data + 1, n - 1);
    if (size > 64 * 1024 * 1024)
        ereport(ERROR, (errmsg("invalid lab frame size")));
    text = palloc(size + 1);
#ifdef LAB_DICT
    init_codec();
    if (ZSTD_decompress_usingDDict(reader, text, size, data + 1, n - 1, dec) !=
        size)
#else
    if (ZSTD_decompress(text, size, data + 1, n - 1) != size)
#endif
        ereport(ERROR, (errmsg("lab decompression failed")));
    text[size] = 0;
    return text;
}

PG_FUNCTION_INFO_V1(lab_json_in);
Datum lab_json_in(PG_FUNCTION_ARGS) {
    PG_RETURN_BYTEA_P(
        pack_json(DirectFunctionCall1(jsonb_in, PG_GETARG_DATUM(0))));
}
PG_FUNCTION_INFO_V1(lab_json_out);
Datum lab_json_out(PG_FUNCTION_ARGS) {
    PG_RETURN_CSTRING(unpack_json(PG_GETARG_BYTEA_PP(0)));
}
PG_FUNCTION_INFO_V1(lab_json_pack);
Datum lab_json_pack(PG_FUNCTION_ARGS) {
    PG_RETURN_BYTEA_P(pack_json(PG_GETARG_DATUM(0)));
}
PG_FUNCTION_INFO_V1(lab_json_unpack);
Datum lab_json_unpack(PG_FUNCTION_ARGS) {
    char *s = unpack_json(PG_GETARG_BYTEA_PP(0));
    PG_RETURN_DATUM(DirectFunctionCall1(jsonb_in, CStringGetDatum(s)));
}
PG_FUNCTION_INFO_V1(lab_json_render);
Datum lab_json_render(PG_FUNCTION_ARGS) {
    char *s = unpack_json(PG_GETARG_BYTEA_PP(0));
    PG_RETURN_TEXT_P(cstring_to_text(s));
}
