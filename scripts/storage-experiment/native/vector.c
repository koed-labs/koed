/* Scratch PG17, pgvector 1024 only. Shuffle float bytes before compression.
 * Delegate text input/output to pgvector so COPY remains compatible. */
#include "postgres.h"
#include "fmgr.h"
#include "varatt.h"
#include "utils/fmgrprotos.h"
#include "utils/lsyscache.h"
#include <zstd.h>

PG_MODULE_MAGIC;
enum { dims = 1024, bytes = dims * 4 };

#ifdef LAB_NIBBLE
/* Keep 24 low bits verbatim. Each high byte is a common signed prefix
 * or an escape into the trailing literal stream. Separate lab build only. */
enum { fixed = 3 * dims + dims / 2 };
static Datum pack_vector(Datum raw) {
    bytea *v = DatumGetByteaP(raw);
    bytea *result = palloc0(VARHDRSZ + fixed + dims);
    unsigned char *out = (unsigned char *)VARDATA(result);
    int16 dim;
    int n = fixed;
    if (VARSIZE(v) != VARHDRSZ + 4 + bytes)
        ereport(ERROR, (errmsg("expected 1024 vector dimensions")));
    memcpy(&dim, VARDATA(v), 2);
    if (dim != dims)
        ereport(ERROR, (errmsg("invalid dimension")));
    for (int i = 0; i < dims; i++) {
        uint32 bits;
        memcpy(&bits, VARDATA(v) + 4 + 4 * i, 4);
        unsigned high = bits >> 24;
        unsigned prefix = (high & 127) - 0x38u;
        unsigned code = prefix < 7 ? prefix + 7 * (high >> 7) : 14;
        if (code == 14)
            out[n++] = high;
        out[3 * i] = bits;
        out[3 * i + 1] = bits >> 8;
        out[3 * i + 2] = bits >> 16;
        out[3 * dims + i / 2] |= code << (4 * (i % 2));
    }
    SET_VARSIZE(result, VARHDRSZ + n);
    PG_RETURN_BYTEA_P(result);
}

static Datum unpack_vector(Datum packed) {
    bytea *v = DatumGetByteaPP(packed);
    bytea *result = palloc0(VARHDRSZ + 4 + bytes);
    const unsigned char *in = (const unsigned char *)VARDATA_ANY(v);
    int size = VARSIZE_ANY_EXHDR(v), n = fixed;
    int16 dim = dims;
    if (size < fixed || size > fixed + dims)
        ereport(ERROR, (errmsg("invalid prefix frame length")));
    SET_VARSIZE(result, VARHDRSZ + 4 + bytes);
    memcpy(VARDATA(result), &dim, 2);
    for (int i = 0; i < dims; i++) {
        unsigned code = (in[3 * dims + i / 2] >> (4 * (i % 2))) & 15;
        if (code == 15 || (code == 14 && n >= size))
            ereport(ERROR, (errmsg("invalid prefix code")));
        uint32 high =
            code == 14 ? in[n++] : 0x38 + code + (code >= 7 ? 121 : 0);
        uint32 bits = in[3 * i] | (in[3 * i + 1] << 8) | (in[3 * i + 2] << 16) |
                      (high << 24);
        memcpy(VARDATA(result) + 4 + 4 * i, &bits, 4);
    }
    if (n != size)
        ereport(ERROR, (errmsg("extra prefix data")));
    PG_RETURN_BYTEA_P(result);
}
#else

static Datum pack_vector(Datum raw) {
    bytea *v = DatumGetByteaP(raw);
    unsigned char shuffled[bytes];
    int16 dim;
    size_t cap = ZSTD_compressBound(bytes);
    bytea *result = palloc(VARHDRSZ + cap);
    size_t size;
    if (VARSIZE(v) != VARHDRSZ + 4 + bytes)
        ereport(ERROR, (errmsg("expected 1024 vector dimensions")));
    memcpy(&dim, VARDATA(v), 2);
    if (dim != dims)
        ereport(ERROR, (errmsg("invalid dimension")));
    for (int i = 0; i < bytes; i++)
        shuffled[(i % 4) * dims + i / 4] = VARDATA(v)[4 + i];
    size = ZSTD_compress(VARDATA(result), cap, shuffled, bytes, 1);
    if (ZSTD_isError(size))
        ereport(ERROR, (errmsg("vector compression failed")));
    SET_VARSIZE(result, VARHDRSZ + size);
    PG_RETURN_BYTEA_P(result);
}

static Datum unpack_vector(Datum packed) {
    bytea *v = DatumGetByteaPP(packed);
    bytea *result = palloc0(VARHDRSZ + 4 + bytes);
    int16 dim = dims;
    unsigned char shuffled[bytes];
    if (ZSTD_decompress(shuffled, bytes, VARDATA_ANY(v),
                        VARSIZE_ANY_EXHDR(v)) != bytes)
        ereport(ERROR, (errmsg("invalid vector frame")));
    SET_VARSIZE(result, VARHDRSZ + 4 + bytes);
    memcpy(VARDATA(result), &dim, 2);
    for (int i = 0; i < bytes; i++)
        VARDATA(result)[4 + i] = shuffled[(i % 4) * dims + i / 4];
    PG_RETURN_BYTEA_P(result);
}

#endif
static Oid vector_type(void) {
    return DatumGetObjectId(
        DirectFunctionCall1(regtypein, CStringGetDatum("public.vector")));
}
PG_FUNCTION_INFO_V1(lab_vec_in);
Datum lab_vec_in(PG_FUNCTION_ARGS) {
    Oid input, param;
    getTypeInputInfo(vector_type(), &input, &param);
    return pack_vector(
        OidInputFunctionCall(input, PG_GETARG_CSTRING(0), param, dims));
}
PG_FUNCTION_INFO_V1(lab_vec_out);
Datum lab_vec_out(PG_FUNCTION_ARGS) {
    Oid output;
    bool varlena;
    getTypeOutputInfo(vector_type(), &output, &varlena);
    PG_RETURN_CSTRING(
        OidOutputFunctionCall(output, unpack_vector(PG_GETARG_DATUM(0))));
}
PG_FUNCTION_INFO_V1(lab_vec_pack);
Datum lab_vec_pack(PG_FUNCTION_ARGS) { return pack_vector(PG_GETARG_DATUM(0)); }
PG_FUNCTION_INFO_V1(lab_vec_unpack);
Datum lab_vec_unpack(PG_FUNCTION_ARGS) {
    return unpack_vector(PG_GETARG_DATUM(0));
}
