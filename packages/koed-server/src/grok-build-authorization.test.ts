import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  AI_CLIENT_CONNECTION_IDS,
  aiClientConnectionsPath,
  grantAiClientConnection,
  grokBuildRevision,
  readAiClientConnections,
  readGrokBuildConsent
} from "@koed-labs/shared/ai-client-connections";
import {
  connectAiClientAfterSetup,
  disconnectAiClientThenRemove
} from "./ai-client-authorization.js";
import { grokBuildRegistrationFingerprint } from "./grok-build-registration.js";

function fixture() {
  const koedHome = mkdtempSync(path.join(tmpdir(), "koed-grok-auth-"));
  onTestFinished(() => rmSync(koedHome, { recursive: true, force: true }));
  const spec = {
    profile: "/demo/.grok",
    installation: "cli" as const,
    mcp: {
      command: "/bin/node",
      args: ["/demo/adapter"],
      env: { KOED_HOME: koedHome }
    },
    hookCommand: "/demo/hook"
  };
  const cli = grokBuildRegistrationFingerprint(koedHome, spec);
  const desktop = grokBuildRegistrationFingerprint(koedHome, {
    ...spec,
    installation: "desktop",
    profile: "/demo/.cursor"
  });
  const result = { ok: true, koedHome };
  const defaults = {
    client: "grok-build" as const,
    koedHome,
    run: () => Promise.resolve(result),
    verify: () => Promise.resolve(true)
  };
  const read = (id: "cli" | "desktop") =>
    readGrokBuildConsent(koedHome, id, id === "cli" ? cli : desktop);
  return { koedHome, spec, cli, desktop, result, defaults, read };
}

it("keeps per-profile consent local, granting only the requested installations", async () => {
  const { cli, desktop, koedHome, defaults, read, spec } = fixture();
  expect(AI_CLIENT_CONNECTION_IDS).not.toContain("grok-build");
  expect(
    (await connectAiClientAfterSetup({ ...defaults, registrations: { cli } }))
      .ok
  ).toBe(true);
  const first = read("cli");
  expect(first).toMatchObject({ revision: 1 });
  expect(read("desktop")).toBeNull();
  const other = grokBuildRegistrationFingerprint(koedHome, {
    ...spec,
    profile: "/demo/.other"
  });
  expect(readGrokBuildConsent(koedHome, "cli", other)).toBeNull();
  expect(() => grokBuildRegistrationFingerprint("/wrong", spec)).toThrow();
  await connectAiClientAfterSetup({ ...defaults, registrations: { cli } });
  expect(grokBuildRevision(koedHome)).toBe(1);
  await connectAiClientAfterSetup({
    ...defaults,
    registrations: { cli, desktop }
  });
  expect(read("desktop")).toMatchObject({ revision: 2 });
  expect(read("cli")).toEqual(first);
  grantAiClientConnection(koedHome, "pi", 0);
  expect(read("cli")).toEqual(first);
  expect(readAiClientConnections(koedHome)?.clients.pi?.connected).toBe(true);
});

it("publishes no partial consent on failed verification or a different home", async () => {
  const { cli, desktop, defaults, result, koedHome, read } = fixture();
  const options = { ...defaults, registrations: { cli, desktop } };
  expect(
    (
      await connectAiClientAfterSetup({
        ...options,
        verify: () => Promise.resolve(false)
      })
    ).ok
  ).toBe(false);
  expect(
    (
      await connectAiClientAfterSetup({
        ...options,
        run: () => Promise.resolve({ ...result, koedHome: "/wrong" })
      })
    ).ok
  ).toBe(false);
  expect(grokBuildRevision(koedHome)).toBe(0);
  expect(read("cli")).toBeNull();
  expect(read("desktop")).toBeNull();
});

it("revokes before failed removal and prevents stale Repair from restoring either grant", async () => {
  const { cli, desktop, defaults, result, koedHome, read } = fixture();
  await connectAiClientAfterSetup({ ...defaults, registrations: { cli } });
  const repair = await connectAiClientAfterSetup({
    ...defaults,
    registrations: { cli, desktop },
    run: async () => {
      const removed = disconnectAiClientThenRemove({
        client: "grok-build",
        koedHome,
        installations: ["cli"],
        remove: () => {
          expect(read("cli")).toBeNull();
          return { ...result, ok: false };
        }
      });
      expect(removed.ok).toBe(false);
      return result;
    }
  });
  expect(repair.ok).toBe(false);
  expect(read("cli")).toBeNull();
  expect(read("desktop")).toBeNull();
});

it("disconnects one installation without moving the other live boundary", async () => {
  const { cli, desktop, defaults, result, koedHome, read } = fixture();
  await connectAiClientAfterSetup({
    ...defaults,
    registrations: { cli, desktop }
  });
  const original = read("desktop");
  disconnectAiClientThenRemove({
    client: "grok-build",
    koedHome,
    installations: ["cli"],
    remove: () => result
  });
  expect(read("cli")).toBeNull();
  expect(read("desktop")).toEqual(original);
});

it("rejects invalid records and still permits removal", () => {
  const { koedHome, result, read } = fixture();
  const file = aiClientConnectionsPath(koedHome);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{");
  expect(read("cli")).toBeNull();
  expect(() => grokBuildRevision(koedHome)).toThrow();
  const removed = disconnectAiClientThenRemove({
    client: "grok-build",
    koedHome,
    installations: ["cli", "desktop"],
    remove: () => result
  });
  expect(removed.ok).toBe(true);
  expect(read("cli")).toBeNull();
});
