// Local experiment. The cache holds only sealed bytes and is never needed for reads.
import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes
} from "node:crypto";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const marker = "koedStudyShared";
export function shareWriter(base) {
  const pending = new Map();
  let total = 0;
  return async (input) => {
    const a = input.aad,
      s = input.scope;
    const canonical = a?.sourceTable === "conversation_items";
    const item = canonical ? a.sourceId : a?.conversationItemId;
    if (
      (!canonical && a?.sourceTable !== "conversation_item_observations") ||
      !item ||
      !s?.projectId ||
      !a.ownerUserId ||
      s.tenantId !== a.ownerUserId ||
      a.visibility !== "personal" ||
      a.encryptionScope !== "personal" ||
      a.teamId ||
      a.teamWorkspaceId ||
      !(a.koedStudyZstdBytes || a.koedStudyDeflateV1) ||
      input.plaintext.length < 256
    )
      return base.encrypt(input);
    const identity = JSON.stringify([
      "item",
      s.tenantId,
      s.projectId,
      a.ownerPrincipalId,
      item,
      a.sourceColumn,
      a.koedStudyZstdBytes,
      a.koedStudyDeflateV1,
      digest(input.plaintext)
    ]);
    const prior = pending.get(identity);
    if (!canonical && !prior) return base.encrypt(input);
    let key, blob;
    if (prior) {
      pending.delete(identity);
      total -= prior.blob.length;
      key = Buffer.from(await base.decrypt(prior.sealed));
      blob = prior.blob;
    } else {
      key = randomBytes(32);
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const data = Buffer.concat([
        cipher.update(input.plaintext),
        cipher.final()
      ]);
      blob = Buffer.concat([nonce, cipher.getAuthTag(), data]);
    }
    try {
      const sealed = await base.encrypt({
        ...input,
        plaintext: key,
        aad: { ...a, [marker]: "1" }
      });
      const pointer = Buffer.from(sealed.ciphertext, "base64");
      assert.equal(pointer.length, 32);
      if (canonical) {
        pending.set(identity, { sealed, blob });
        total += blob.length;
        while (pending.size > 128 || total > 4 * 1024 * 1024) {
          const id = pending.keys().next().value;
          total -= pending.get(id).blob.length;
          pending.delete(id);
        }
      }
      return {
        ...sealed,
        ciphertext: Buffer.concat([pointer, blob]).toString("base64")
      };
    } finally {
      key.fill(0);
    }
  };
}

export async function openShared(base, envelope) {
  if (!Object.hasOwn(envelope.aad, marker)) return base.decrypt(envelope);
  assert.equal(envelope.aad[marker], "1");
  const frame = Buffer.from(envelope.ciphertext, "base64");
  assert.ok(frame.length > 60);
  const key = Buffer.from(
    await base.decrypt({
      ...envelope,
      ciphertext: frame.subarray(0, 32).toString("base64")
    })
  );
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, frame.subarray(32, 44));
    cipher.setAuthTag(frame.subarray(44, 60));
    return Buffer.concat([cipher.update(frame.subarray(60)), cipher.final()]);
  } finally {
    key.fill(0);
  }
}
