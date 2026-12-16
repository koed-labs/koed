/* Scratch PG17 only. Every representation decodes to the exact input bytes. */
#include "postgres.h"
#include "fmgr.h"
#include "varatt.h"
#include "utils/builtins.h"
#include "utils/uuid.h"
#include "utils/fmgrprotos.h"

PG_MODULE_MAGIC;
static const char *prefixes[] = {
    "", "conversation-item:", "conversation-item-observation:"};
static const char hex[] = "0123456789abcdef";
#ifdef LAB_TAGS
/* Append only: indexes in this list are part of the scratch format. */
static const char *tags[] = {"codex-transcript-v1",
                             "codex-transcript-v2",
                             "transcript",
                             "reconciliation",
                             "response_item",
                             "event_msg",
                             "session_meta",
                             "turn_context",
                             "compacted",
                             "function_call",
                             "function_call_output",
                             "message",
                             "reasoning",
                             "token_count",
                             "task_started",
                             "task_complete",
                             "agent_message",
                             "user_message",
                             "agent_reasoning",
                             "custom_tool_call",
                             "custom_tool_call_output",
                             "persisted",
                             "duplicate",
                             "snapshot",
                             "historical_import_backfill",
                             "projected",
                             "codex",
                             "control",
                             "web_search_call"
#ifdef LAB_FIELD_NAMES
                             ,
                             "raw_json",
                             "raw_text",
                             "metadata",
                             "tool_input",
                             "tool_response",
                             "source_text",
                             "content",
                             "content_json",
                             "payload",
                             "summary_text",
                             "body_text",
                             "source_items_json"
#endif
};
#endif

PG_FUNCTION_INFO_V1(lab_key_in);
Datum lab_key_in(PG_FUNCTION_ARGS) {
    const char *s = PG_GETARG_CSTRING(0);
    size_t len = strlen(s);
    bytea *v;
#ifdef LAB_TAGS
    for (int i = 0; i < lengthof(tags); i++) {
        if (strcmp(s, tags[i]))
            continue;
        v = palloc(VARHDRSZ + 1);
        SET_VARSIZE(v, VARHDRSZ + 1);
        VARDATA(v)[0] = 16 + i;
        PG_RETURN_BYTEA_P(v);
    }
#endif
    if (len == 36) {
        bool canonical = true;
        for (int j = 0; j < 36; j++) {
            bool sep = j == 8 || j == 13 || j == 18 || j == 23;
            if (sep ? s[j] != '-' : !strchr(hex, s[j])) {
                canonical = false;
                break;
            }
        }
        if (canonical) {
            pg_uuid_t *u =
                DatumGetUUIDP(DirectFunctionCall1(uuid_in, CStringGetDatum(s)));
            v = palloc(VARHDRSZ + 17);
            SET_VARSIZE(v, VARHDRSZ + 17);
            VARDATA(v)[0] = 4;
            memcpy(VARDATA(v) + 1, u->data, UUID_LEN);
            PG_RETURN_BYTEA_P(v);
        }
    }
    for (int i = 0; i < lengthof(prefixes); i++) {
        size_t prefix = strlen(prefixes[i]);
        if (len != prefix + 64 || strncmp(s, prefixes[i], prefix) ||
            strspn(s + prefix, hex) != 64)
            continue;
        v = palloc(VARHDRSZ + 33);
        SET_VARSIZE(v, VARHDRSZ + 33);
        VARDATA(v)[0] = i + 1;
        for (int j = 0; j < 32; j++) {
            int high = strchr(hex, s[prefix + 2 * j]) - hex;
            int low = strchr(hex, s[prefix + 2 * j + 1]) - hex;
            VARDATA(v)[j + 1] = (char)((high << 4) | low);
        }
        PG_RETURN_BYTEA_P(v);
    }
#ifdef LAB_TAGS
    if (len > 64 && s[len - 65] == ':' && strspn(s + len - 64, hex) == 64) {
        size_t prefix = len - 64;
        v = palloc(VARHDRSZ + 33 + prefix);
        SET_VARSIZE(v, VARHDRSZ + 33 + prefix);
        VARDATA(v)[0] = 5;
        memcpy(VARDATA(v) + 1, s, prefix);
        for (int j = 0; j < 32; j++) {
            int high = strchr(hex, s[prefix + 2 * j]) - hex;
            int low = strchr(hex, s[prefix + 2 * j + 1]) - hex;
            VARDATA(v)[prefix + j + 1] = (char)((high << 4) | low);
        }
        PG_RETURN_BYTEA_P(v);
    }
#endif
    v = palloc(VARHDRSZ + 1 + len);
    SET_VARSIZE(v, VARHDRSZ + 1 + len);
    VARDATA(v)[0] = 0;
    memcpy(VARDATA(v) + 1, s, len);
    PG_RETURN_BYTEA_P(v);
}

static char *expand_key(bytea *v) {
    size_t len = VARSIZE_ANY_EXHDR(v);
    const unsigned char *p = (const unsigned char *)VARDATA_ANY(v);
    size_t prefix;
    char *out;
    if (len == 17 && p[0] == 4) {
        pg_uuid_t u;
        memcpy(u.data, p + 1, UUID_LEN);
        return DatumGetCString(
            DirectFunctionCall1(uuid_out, UUIDPGetDatum(&u)));
    }
#ifdef LAB_TAGS
    if (len == 1 && p[0] >= 16 && p[0] - 16 < lengthof(tags))
        return pstrdup(tags[p[0] - 16]);
    if (len > 33 && p[0] == 5) {
        prefix = len - 33;
        out = palloc(prefix + 65);
        memcpy(out, p + 1, prefix);
        p += prefix;
    } else
#endif
    {
        if (len < 1 || p[0] > lengthof(prefixes) || (p[0] && len != 33))
            ereport(ERROR, (errmsg("invalid compact identifier")));
        if (!p[0])
            return pnstrdup((const char *)p + 1, len - 1);
        prefix = strlen(prefixes[p[0] - 1]);
        out = palloc(prefix + 65);
        memcpy(out, prefixes[p[0] - 1], prefix);
    }
    for (int i = 0; i < 32; i++) {
        out[prefix + 2 * i] = hex[p[i + 1] >> 4];
        out[prefix + 2 * i + 1] = hex[p[i + 1] & 15];
    }
    out[prefix + 64] = 0;
    return out;
}

PG_FUNCTION_INFO_V1(lab_key_out);
Datum lab_key_out(PG_FUNCTION_ARGS) {
    PG_RETURN_CSTRING(expand_key(PG_GETARG_BYTEA_PP(0)));
}

/* C / C.UTF-8 collation only, not locale-sensitive sorting. */
static int compare_keys(FunctionCallInfo fcinfo) {
    char *a = expand_key(PG_GETARG_BYTEA_PP(0));
    char *b = expand_key(PG_GETARG_BYTEA_PP(1));
    int result = strcmp(a, b);
    pfree(a);
    pfree(b);
    return result;
}
PG_FUNCTION_INFO_V1(lab_key_cmp);
Datum lab_key_cmp(PG_FUNCTION_ARGS) { PG_RETURN_INT32(compare_keys(fcinfo)); }
#define TEST_KEY(name, op)                                                     \
    PG_FUNCTION_INFO_V1(name);                                                 \
    Datum name(PG_FUNCTION_ARGS) { PG_RETURN_BOOL(compare_keys(fcinfo) op 0); }
TEST_KEY(lab_key_eq, ==)
TEST_KEY(lab_key_lt, <)
TEST_KEY(lab_key_le, <=)
TEST_KEY(lab_key_ge, >=)
TEST_KEY(lab_key_gt, >)
