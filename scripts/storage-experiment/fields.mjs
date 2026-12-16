import assert from "node:assert/strict";
import { openShared } from "./shared.mjs";
import {
  constants,
  zstdCompressSync,
  zstdDecompressSync,
  deflateRawSync,
  inflateRawSync
} from "node:zlib";

// Immutable v1 dictionary. Public schema names only; no cross-record state.
const dictionary = Buffer.from(
  JSON.stringify({
    timestamp: "",
    type: "event_msg",
    payload: {
      type: "",
      turn_id: "",
      call_id: "",
      name: "",
      arguments: "",
      output: "",
      message: "",
      content: []
    },
    sourceKind: "codex",
    sourceTransport: "historical_import",
    sourceRecordType: "response_item",
    sourceEventType: "function_call_output",
    sourceItemHash: "",
    sourceChunkIndex: 0,
    sourceChunkCount: 1,
    transcriptType: "",
    transcriptParentType: "",
    transcriptIndex: 0,
    transcriptId: "",
    transcriptByteOffset: 0,
    transcriptSourceLineNumber: 0,
    transcriptAssignedTurnId: "",
    sourceEventTimeAccuracy: "",
    canonicalIdentityBasis: "",
    toolEventKind: "",
    toolName: "",
    toolCallId: "",
    callId: "",
    canonicalConversationItemKey: "",
    appServerItemType: "",
    sourceRuntime: "codex-cli",
    sourceComponentId: "",
    storageSanitization: {},
    normalizedImportProvenance: {},
    threadKind: "conversation",
    phase: "",
    status: "",
    includeInLcm: true
  })
);

export function packInput(input) {
  if (input.ciphertextLocation !== "encrypted_field_payloads") return input;
  const bytes = Buffer.from(input.plaintext);

  const small = bytes.length >= 96 && bytes.length <= 65536;
  if ((!small && bytes.length < 512) || bytes.length > 16 * 1024 * 1024)
    return input;
  const candidate = zstdCompressSync(bytes, {
    params: { [constants.ZSTD_c_compressionLevel]: 9 }
  });
  if (small) {
    const packed = deflateRawSync(bytes, { dictionary, level: 9 });
    if (packed.length + 24 < bytes.length && packed.length < candidate.length)
      return {
        ...input,
        plaintext: packed,
        aad: { ...input.aad, koedStudyDeflateV1: bytes.length }
      };
  }
  return candidate.length + 64 < bytes.length
    ? {
        ...input,
        plaintext: candidate,
        aad: { ...input.aad, koedStudyZstdBytes: bytes.length }
      }
    : input;
}

export async function readField(base, envelope, resolver) {
  const value = await unpackStoredField(base, envelope);
  if (!Object.hasOwn(envelope.aad, "koedStudyLine")) return value;
  if (!resolver) throw new Error("Journal required for linked field");
  return resolver.decode(envelope, value);
}

export async function unpackStoredField(base, envelope) {
  const decoded = await openShared(base, envelope);
  const deflate = envelope.aad.koedStudyDeflateV1;
  if (deflate !== undefined)
    assert.equal(envelope.aad.koedStudyZstdBytes, undefined);
  const marker = deflate ?? envelope.aad.koedStudyZstdBytes;
  if (marker === undefined) return decoded;
  const size = Number(marker);
  assert.ok(marker === size || marker === String(size));
  assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 16 * 1024 * 1024);
  const restored =
    deflate === undefined
      ? zstdDecompressSync(decoded, { maxOutputLength: size })
      : inflateRawSync(decoded, { dictionary, maxOutputLength: size });
  assert.equal(restored.length, size);
  return restored;
}
