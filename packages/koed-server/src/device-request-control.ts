import { randomBytes, randomUUID } from "node:crypto";
import type { PdsApplicationSecretStore } from "@koed-labs/shared";
import {
  decryptPersonalDevicePairingMessage as decrypt,
  encryptPersonalDevicePairingMessage as encrypt
} from "./personal-device-request-crypto.js";

// The pipe name is not a credential. Only publish the new session after
// listen succeeds, through the same protected store as pending requests.
const reference = "pds-local-request-control";
const unavailable = () => new Error("Device request control is unavailable.");
const pipe = (id: string) => "\\\\.\\pipe\\koed-device-request-" + id;
const lifetime = 30_000;

export function createDeviceRequestControl(store: PdsApplicationSecretStore) {
  const session = {
    invitationId: randomUUID(),
    token: randomBytes(32).toString("base64url")
  };
  const published = JSON.stringify(session);
  const used = new Map<string, number>();
  return {
    path: pipe(session.invitationId),
    publish() {
      store.put(reference, published);
    },
    close() {
      if (store.get(reference) === published) store.delete(reference);
    },
    accept(raw: unknown) {
      const { messageId, value } = decrypt(raw, {
        ...session,
        direction: "request"
      });
      const now = Date.now();
      for (const [id, expiry] of used) if (expiry <= now) used.delete(id);
      const expires = value.expires;
      if (
        typeof expires !== "number" ||
        !Number.isSafeInteger(expires) ||
        expires <= now ||
        expires > now + lifetime ||
        used.has(messageId) ||
        used.size >= 1024
      )
        throw unavailable();
      used.set(messageId, expires);
      return {
        value,
        respond: (response: Record<string, unknown>) =>
          encrypt(response, { ...session, direction: "response", messageId })
      };
    }
  };
}

export function prepareDeviceRequestCommand(
  store: PdsApplicationSecretStore,
  input: Record<string, unknown>
) {
  const stored = store.get(reference);
  if (!stored) throw new Error("Start Koed before connecting this device.");
  let session: unknown;
  try {
    session = JSON.parse(stored);
  } catch {
    throw unavailable();
  }
  if (
    !session ||
    typeof session !== "object" ||
    !("invitationId" in session) ||
    !("token" in session) ||
    typeof session.invitationId !== "string" ||
    typeof session.token !== "string"
  )
    throw unavailable();
  // The pairing codec validates both the UUID and the key before either
  // reaches the transport.
  const { invitationId, token } = session;
  const request = encrypt(
    { ...input, expires: Date.now() + lifetime },
    { invitationId, token, direction: "request" }
  );
  return {
    path: pipe(invitationId),
    request,
    read(response: unknown) {
      const { value, messageId } = decrypt(response, {
        invitationId,
        token,
        direction: "response"
      });
      if (messageId !== request.message_id) throw unavailable();
      return value;
    }
  };
}
