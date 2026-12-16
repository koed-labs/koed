// A single bounded import per process. Segment data never passes to callers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recover, unpackSegment } from "./journal.mjs";
const hash = (bytes) => createHash("sha256").update(bytes).digest("base64url");
export async function intakeLines(pool, dir, name, key) {
  assert.match(dir, /^\/tmp\/koed-space\.[A-Za-z0-9]+$/);
  const stats = { checked: 0, links: 0, reads: 0 };
  let segments = [],
    held = 0;
  const cache = new Map();
  function clear() {
    for (const { data } of cache.values()) data.fill(0);
    cache.clear();
    held = 0;
  }
  async function refresh() {
    clear();
    segments = (
      await pool.query(`select a.owner_user_id,a.session_id,a.external_session_id,s.id,s.artifact_id,s.storage_key,s.plaintext_size,s.plaintext_digest,s.source_start_line::int as lo,s.source_end_line::int as hi
   from conversation_source_segments s join conversation_source_artifacts a on a.id=s.artifact_id
   where a.source_kind='codex' and s.storage_provider='filesystem'`)
    ).rows;
    assert.ok(segments.length <= 16);
  }
  function bytes(s, pos) {
    assert.ok(Number.isInteger(pos) && pos >= 0 && pos < s.hi - s.lo);
    if (!cache.has(s.id)) {
      assert.ok(
        /^[a-f0-9-]{36}$/.test(s.artifact_id) &&
          /^[a-f0-9]{64}$/.test(s.plaintext_digest)
      );
      assert.ok(
        s.storage_key === s.artifact_id + "/" + s.plaintext_digest + ".segment"
      );
      const file = join(dir, name, "source-journal", s.storage_key);
      assert.ok(
        realpathSync(file) === file && Number(s.plaintext_size) <= 4000000
      );
      const data = unpackSegment(
        recover(readFileSync(file), s.storage_key, key),
        s.plaintext_digest,
        Number(s.plaintext_size)
      );
      if (held + data.length > 4000000) clear();
      assert.equal(
        createHash("sha256").update(data).digest("hex"),
        s.plaintext_digest
      );
      const offsets = [0];
      for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1))
        offsets.push(i + 1);
      held += data.length;
      cache.set(s.id, { data, offsets });
      stats.reads++;
    }
    const { data, offsets } = cache.get(s.id);
    assert.ok(pos < offsets.length);
    return Buffer.from(
      JSON.stringify(
        JSON.parse(
          data.toString("utf8", offsets[pos], offsets[pos + 1] ?? data.length)
        )
      )
    );
  }
  function encode(input) {
    if (!Object.hasOwn(input.aad ?? {}, "labLine")) return input;
    const { labLine, labSession, ...aad } = input.aad;
    const fallback = { ...input, aad };
    stats.checked++;
    if (
      aad.sourceTable !== "conversation_item_observations" ||
      aad.sourceColumn !== "raw_json" ||
      aad.visibility !== "personal" ||
      aad.encryptionScope !== "personal" ||
      input.scope.tenantId !== aad.ownerUserId ||
      !Number.isInteger(labLine) ||
      !labSession
    )
      return fallback;
    if (aad.conversationItemId) return fallback;
    const candidates = segments.filter(
      (s) =>
        s.owner_user_id === aad.ownerUserId &&
        s.external_session_id === labSession &&
        s.lo <= labLine &&
        labLine < s.hi
    );
    if (candidates.length !== 1) return fallback;
    const s = candidates[0],
      pos = labLine - s.lo,
      raw = Buffer.from(input.plaintext);
    if (raw.length < 256 || !bytes(s, pos).equals(raw)) return fallback;
    stats.links++;
    return {
      ...input,
      plaintext: JSON.stringify({ pos, digest: hash(raw) }),
      aad: { ...aad, koedStudyLine: s.id }
    };
  }
  function decode(envelope, value) {
    const a = envelope.aad;
    if (!a.koedStudyLine) return value;
    const s = segments.find((x) => x.id === a.koedStudyLine);
    assert.ok(
      s &&
        s.owner_user_id === a.ownerUserId &&
        s.session_id === envelope.scope.projectId &&
        envelope.scope.tenantId === a.ownerUserId &&
        a.visibility === "personal" &&
        a.encryptionScope === "personal" &&
        a.sourceTable === "conversation_item_observations" &&
        a.sourceColumn === "raw_json"
    );
    const { pos, digest } = JSON.parse(Buffer.from(value));
    const raw = bytes(s, pos);
    assert.ok(hash(raw) === digest);
    return raw;
  }
  return { stats, encode, decode, refresh, clear };
}
