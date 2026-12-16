// Local study only. Keep the signature, digest and offsets over the original bytes.
import assert from "node:assert/strict";
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes
} from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

const prefix = Buffer.from("KOED:ZSTD:1\0");
const header = prefix.length + 4 + 32;
const limit = 16 * 1024 * 1024;
const digest = (data) => createHash("sha256").update(data).digest();

export function packSegment(bytes) {
  if (bytes.length < 512 || bytes.length > limit) return bytes;
  const frame = zstdCompressSync(bytes);
  if (header + frame.length + 64 >= bytes.length) return bytes;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([prefix, length, digest(frame), frame]);
}

export function unpackSegment(bytes, expectedDigest, maximumBytes) {
  if (!Number.isSafeInteger(maximumBytes) || bytes.length > maximumBytes)
    throw new Error("Source journal read limit exceeded");
  // A legacy binary segment can start with any prefix.
  if (
    !bytes.subarray(0, prefix.length).equals(prefix) ||
    digest(bytes).toString("hex") === expectedDigest
  )
    return bytes;
  if (bytes.length <= header)
    throw new Error("Incomplete source journal segment");
  const size = bytes.readUInt32BE(prefix.length);
  const frame = bytes.subarray(header);
  if (
    size <= bytes.length ||
    size > maximumBytes ||
    size > limit ||
    !digest(frame).equals(bytes.subarray(prefix.length + 4, header))
  )
    throw new Error("Invalid source journal segment");
  const original = zstdDecompressSync(frame, { maxOutputLength: size });
  if (original.length !== size)
    throw new Error("Source journal length mismatch");
  return original;
}

const frame = Buffer.from("KJ01");
const overhead = 32;
export function protect(bytes, id, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("KJ01:" + id));
  return Buffer.concat([
    frame,
    nonce,
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag()
  ]);
}
export function recover(bytes, id, journalKey) {
  assert.ok(bytes.length >= overhead && bytes.subarray(0, 4).equals(frame));
  const cipher = createDecipheriv(
    "aes-256-gcm",
    journalKey,
    bytes.subarray(4, 16)
  );
  cipher.setAAD(Buffer.from("KJ01:" + id));
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([
    cipher.update(bytes.subarray(16, -16)),
    cipher.final()
  ]);
}

export function journalCodec(key) {
  return {
    overhead: key ? overhead : 0,
    encode(bytes, id) {
      const packed = packSegment(bytes);
      return key ? protect(packed, id, key) : packed;
    },
    decode(bytes, id, hash, limit) {
      return unpackSegment(
        key ? recover(bytes, id, key) : Buffer.from(bytes),
        hash,
        limit
      );
    }
  };
}
