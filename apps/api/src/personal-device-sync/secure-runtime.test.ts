import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  antigravitySourceAdapters,
  canonicalizePdsJson,
  parseCanonicalPdsJson,
  pdsSessionPackageDigest,
  signPdsRecord
} from "@koed-labs/shared";
import {
  createReloadablePdsSecureKeyProviderFromEnvironment,
  PDS_RELOADABLE_READINESS_TTL_MS,
  createPdsSecureRuntimeFromEnvironment,
  createPdsSecureRuntimeForApiStartup,
  serializePdsCheckpointSourceForEncryptedStorage,
  serializePdsPackageForEncryptedStorage
} from "./secure-runtime.js";

const rawPair = (type: "ed25519" | "x25519") => {
  const pair =
    type === "ed25519"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("x25519");
  const publicJwk = pair.publicKey.export({ format: "jwk" });
  const privateJwk = pair.privateKey.export({ format: "jwk" });
  if (typeof publicJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw new Error("PDS test key export failed");
  }
  return {
    privateKey: pair.privateKey,
    publicKey: publicJwk.x,
    privateSeed: privateJwk.d
  };
};

const reloadableRuntimeSecret = () => {
  const authority = rawPair("ed25519");
  const signing = rawPair("ed25519");
  const kem = rawPair("x25519");
  const groupId = randomBytes(16).toString("base64url");
  const deviceId = randomBytes(16).toString("base64url");
  const signingKeyId = randomBytes(16).toString("base64url");
  const kemKeyId = randomBytes(16).toString("base64url");
  const authorityKeyId = randomBytes(16).toString("base64url");
  const authorityHead = randomBytes(32).toString("base64url");
  const unsigned = {
    protocol: "koed/pds/v1",
    groupId,
    deviceId,
    deviceSigningKeyId: signingKeyId,
    deviceSigningPublicKey: signing.publicKey,
    deviceKemKeyId: kemKeyId,
    deviceKemPublicKey: kem.publicKey,
    epoch: "1",
    operationFamilies: ["pds_relay"],
    statementSequence: "1",
    statementHash: authorityHead,
    issuedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString()
  };
  const certificate = canonicalizePdsJson({
    ...unsigned,
    authoritySignature: {
      keyId: authorityKeyId,
      signature: signPdsRecord(
        "membership-certificate",
        unsigned,
        authority.privateKey
      )
    }
  });
  return {
    version: 1,
    userId: "user-one",
    relayUrl: "https://relay.example",
    groupId,
    device: {
      id: deviceId,
      originDeploymentId: randomBytes(16).toString("base64url"),
      signingKeyId,
      signingPrivateSeed: signing.privateSeed,
      kemKeyId,
      kemPrivateSeed: kem.privateSeed
    },
    authority: {
      keyId: authorityKeyId,
      publicKey: authority.publicKey,
      head: authorityHead
    },
    recovery: {
      signingKeyId: randomBytes(16).toString("base64url"),
      signingPublicKey: rawPair("ed25519").publicKey
    },
    certificate,
    recipientCertificates: [certificate],
    groupSecrets: {
      currentEpoch: "1",
      contentKey: randomBytes(32).toString("base64url"),
      sourceFingerprintKey: randomBytes(32).toString("base64url"),
      tombstoneFloorKey: randomBytes(32).toString("base64url"),
      projectAliasKey: randomBytes(32).toString("base64url")
    }
  };
};

describe("PDS secure runtime", () => {
  it("accepts validated private Project epoch history after a key refresh", async () => {
    const secret = reloadableRuntimeSecret();
    const runtime = await createPdsSecureRuntimeFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_RUNTIME_SECRET_REF: "runtime"
      },
      {
        resolveHeadlessSecret: async () =>
          JSON.stringify({
            ...secret,
            historicalProjectKeys: {
              "0": randomBytes(32).toString("base64url")
            }
          })
      }
    );
    expect(runtime.secureKeyProvider).not.toBeNull();
    const invalid = await createPdsSecureRuntimeFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_RUNTIME_SECRET_REF: "runtime"
      },
      {
        resolveHeadlessSecret: async () =>
          JSON.stringify({
            ...secret,
            historicalProjectKeys: { "0": "invalid" }
          })
      }
    );
    expect(invalid.secureKeyProvider).toBeNull();
  });
  it("stores retained packages in the strict canonical relay wire form", () => {
    const serialized = serializePdsPackageForEncryptedStorage({
      z: "last",
      a: { n: "1", b: true }
    });

    expect(serialized).toBe('{"a":{"b":true,"n":"1"},"z":"last"}');
    expect(parseCanonicalPdsJson(serialized)).toEqual({
      a: { b: true, n: "1" },
      z: "last"
    });
  });

  it("loads and verifies a headless authority signer by opaque reference", async () => {
    const pair = generateKeyPairSync("ed25519");
    const privateJwk = pair.privateKey.export({ format: "jwk" });
    const secret = JSON.stringify({
      version: 1,
      keyId: "authority_one",
      publicKey: privateJwk.x,
      privateSeed: privateJwk.d
    });
    const resolved: string[] = [];
    const runtime = await createPdsSecureRuntimeFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      },
      {
        resolveHeadlessSecret: async (reference) => {
          resolved.push(reference);
          return secret;
        }
      }
    );

    expect(resolved).toEqual(["pds-authority"]);
    expect(runtime.authoritySigner).toMatchObject({
      keyId: "authority_one",
      publicKey: privateJwk.x
    });
    expect(runtime.secureKeyProvider).toBeNull();
  });

  it("loads a separate local authority from the application provider", async () => {
    const pair = generateKeyPairSync("ed25519");
    const privateJwk = pair.privateKey.export({ format: "jwk" });
    const runtime = await createPdsSecureRuntimeFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      },
      {
        resolveHeadlessSecret: async (reference) =>
          reference === "pds-authority"
            ? JSON.stringify({
                version: 1,
                keyId: "local-authority",
                publicKey: privateJwk.x,
                privateSeed: privateJwk.d
              })
            : null
      }
    );
    expect(runtime.authoritySigner).toMatchObject({
      keyId: "local-authority",
      publicKey: privateJwk.x
    });
    expect(runtime.secureKeyProvider).toBeNull();
  });

  it("retries a transient Desktop authority handoff before API startup", async () => {
    const pair = generateKeyPairSync("ed25519");
    const privateJwk = pair.privateKey.export({ format: "jwk" });
    let resolutions = 0;
    const delays: number[] = [];
    const runtime = await createPdsSecureRuntimeForApiStartup(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      },
      {
        resolveHeadlessSecret: async () => {
          resolutions += 1;
          return resolutions < 3
            ? null
            : JSON.stringify({
                version: 1,
                keyId: "local-authority",
                publicKey: privateJwk.x,
                privateSeed: privateJwk.d
              });
        },
        sleep: (delayMs) => {
          delays.push(delayMs);
          return Promise.resolve();
        }
      }
    );

    expect(resolutions).toBe(3);
    expect(delays).toEqual([100, 100]);
    expect(runtime.authoritySigner).toMatchObject({
      keyId: "local-authority",
      publicKey: privateJwk.x
    });
  });

  it("refuses API startup when a configured authority stays unavailable", async () => {
    await expect(
      createPdsSecureRuntimeForApiStartup(
        {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
          PDS_AUTHORITY_SECRET_REF: "pds-authority"
        },
        {
          attempts: 3,
          resolveHeadlessSecret: async () => null,
          sleep: () => Promise.resolve()
        }
      )
    ).rejects.toThrow(
      "Configured Personal Device Sync authority could not be loaded."
    );
  });

  it("mints a new Authority key on a genuinely fresh installation", async () => {
    const stored: Record<string, string> = {};
    const runtime = await createPdsSecureRuntimeForApiStartup(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      },
      {
        attempts: 1,
        resolveHeadlessSecret: async (reference) => stored[reference] ?? null,
        putHeadlessSecret: (reference, value) => {
          stored[reference] = value;
          return true;
        },
        hasAnyPersonalDeviceGroup: async () => false
      }
    );

    expect(runtime.authoritySigner).not.toBeNull();
    expect(stored["pds-authority"]).toBeDefined();
  });

  it("fails closed instead of minting when an existing Personal Device Group has no matching Authority key", async () => {
    let putCalled = false;
    await expect(
      createPdsSecureRuntimeForApiStartup(
        {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
          PDS_AUTHORITY_SECRET_REF: "pds-authority"
        },
        {
          attempts: 1,
          resolveHeadlessSecret: async () => null,
          putHeadlessSecret: () => {
            putCalled = true;
            return true;
          },
          hasAnyPersonalDeviceGroup: async () => true
        }
      )
    ).rejects.toThrow(
      "Detected an existing Personal Device Group with no matching Authority key"
    );
    expect(putCalled).toBe(false);
  });

  it("does not read the provider while Personal Device Sync is disabled", async () => {
    let resolutions = 0;
    const resolveHeadlessSecret = () => {
      resolutions += 1;
      return Promise.resolve(null);
    };
    for (const flag of [undefined, "", "false"]) {
      const environment = {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: flag,
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_AUTHORITY_SECRET_REF: "pds-authority",
        PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
      };
      await expect(
        createPdsSecureRuntimeForApiStartup(environment, {
          resolveHeadlessSecret
        })
      ).resolves.toEqual({ authoritySigner: null, secureKeyProvider: null });
      await expect(
        createPdsSecureRuntimeFromEnvironment(environment, {
          resolveHeadlessSecret
        })
      ).resolves.toEqual({ authoritySigner: null, secureKeyProvider: null });
      expect(
        createReloadablePdsSecureKeyProviderFromEnvironment(environment, {
          resolveHeadlessSecret
        })
      ).toBeNull();
    }
    expect(resolutions).toBe(0);
  });

  it("rejects an invalid Personal Device Sync flag at API startup", async () => {
    await expect(
      createPdsSecureRuntimeForApiStartup({
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "yes",
        PDS_SECRET_PROVIDER: "headless",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      })
    ).rejects.toThrow(
      'KOED_PERSONAL_DEVICE_SYNC_ENABLED must be exactly "true" or "false"'
    );
  });

  it("refuses a configured authority without a secure provider", async () => {
    await expect(
      createPdsSecureRuntimeForApiStartup({
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_AUTHORITY_SECRET_REF: "pds-authority"
      })
    ).rejects.toThrow(
      "Configured Personal Device Sync authority provider is invalid."
    );
  });

  it("fails closed when a headless authority seed does not match its public key", async () => {
    const first = generateKeyPairSync("ed25519").privateKey.export({
      format: "jwk"
    });
    const second = generateKeyPairSync("ed25519").privateKey.export({
      format: "jwk"
    });
    await expect(
      createPdsSecureRuntimeFromEnvironment(
        {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
          PDS_AUTHORITY_SECRET_REF: "pds-authority"
        },
        {
          resolveHeadlessSecret: async () =>
            JSON.stringify({
              version: 1,
              keyId: "authority_one",
              publicKey: first.x,
              privateSeed: second.d
            })
        }
      )
    ).resolves.toEqual({ authoritySigner: null, secureKeyProvider: null });
  });

  it("rejects authority private material from desktop bridge runtime payload", async () => {
    const secret = JSON.stringify({
      version: 1,
      userId: "user_one",
      relayUrl: "https://relay.example",
      groupId: "group_one",
      device: {
        id: "device_one",
        originDeploymentId: "deployment_one",
        signingKeyId: "signing_one",
        signingPrivateSeed: "seed",
        kemKeyId: "kem_one",
        kemPrivateSeed: "seed"
      },
      authority: {
        keyId: "authority_one",
        publicKey: "public",
        head: "head",
        secretSeed: "must-never-be-accepted"
      },
      certificate: "certificate",
      recipientCertificates: [],
      groupSecrets: {
        currentEpoch: "1",
        contentKey: "content",
        sourceFingerprintKey: "fingerprint",
        tombstoneFloorKey: "floor",
        projectAliasKey: "project"
      }
    });
    await expect(
      createPdsSecureRuntimeFromEnvironment(
        {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
          PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
        },
        { resolveHeadlessSecret: async () => secret }
      )
    ).resolves.toEqual({ authoritySigner: null, secureKeyProvider: null });
  });

  it("adopts a protected application runtime after API startup", async () => {
    let stored: string | null = null;
    let clock = 1_000;
    const resolved: string[] = [];
    const provider = createReloadablePdsSecureKeyProviderFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
      },
      {
        resolveHeadlessSecret: async (reference) => {
          resolved.push(reference);
          return stored;
        },
        now: () => clock
      }
    );
    expect(provider).not.toBeNull();
    await expect(provider?.isReady?.()).resolves.toBe(false);
    await expect(
      provider?.getSourceContext({
        userId: "user-one",
        groupId: "group-one"
      })
    ).resolves.toBeNull();
    expect(resolved).toHaveLength(2);

    const runtime = reloadableRuntimeSecret();
    stored = JSON.stringify(runtime);
    // The capability probe reuses its recent answer instead of running the
    // provider command on every /v1/capabilities request.
    await expect(provider?.isReady?.()).resolves.toBe(false);
    expect(resolved).toHaveLength(2);
    // Operations that use the secret always read it fresh.
    await expect(
      provider?.getSourceContext({
        userId: runtime.userId,
        groupId: runtime.groupId
      })
    ).resolves.toMatchObject({
      originDeploymentId: runtime.device.originDeploymentId,
      originDeviceId: runtime.device.id
    });
    await expect(
      provider?.getSourceContext({
        userId: "different-user",
        groupId: runtime.groupId
      })
    ).resolves.toBeNull();
    // A fresh read also refreshes the capability answer.
    await expect(provider?.isReady?.()).resolves.toBe(true);
    expect(resolved).toHaveLength(4);

    stored = null;
    clock += PDS_RELOADABLE_READINESS_TTL_MS;
    await expect(provider?.isReady?.()).resolves.toBe(false);
    expect(resolved).toEqual(Array(5).fill("desktop-pds-ref"));
  });

  it("reads the secret again after invalidation, ignoring older lookups", async () => {
    let stored: string | null = null;
    let release!: () => void;
    let hold = false;
    const provider = createReloadablePdsSecureKeyProviderFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
      },
      {
        resolveHeadlessSecret: async () => {
          const value = stored;
          if (hold) await new Promise<void>((resolve) => (release = resolve));
          return value;
        },
        now: () => 1_000
      }
    );
    await expect(provider?.isReady?.()).resolves.toBe(false);

    hold = true;
    const stale = provider?.getSourceContext({
      userId: "user-one",
      groupId: "group-one"
    });
    const runtime = reloadableRuntimeSecret();
    stored = JSON.stringify(runtime);
    hold = false;
    provider?.invalidate?.();
    // A lookup after invalidation does not join the one that began before.
    await expect(
      provider?.getSourceContext({
        userId: runtime.userId,
        groupId: runtime.groupId
      })
    ).resolves.not.toBeNull();
    release();
    await expect(stale).resolves.toBeNull();
    // The older lookup finishing late does not overwrite readiness.
    await expect(provider?.isReady?.()).resolves.toBe(true);
  });

  it("shares one provider lookup between concurrent readiness checks", async () => {
    let release!: (value: string | null) => void;
    const resolveHeadlessSecret = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          release = resolve;
        })
    );
    const provider = createReloadablePdsSecureKeyProviderFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
      },
      { resolveHeadlessSecret }
    );
    const isReady = provider?.isReady;
    if (!isReady) throw new Error("expected a reloadable provider");
    const checks = [isReady(), isReady()];
    release(JSON.stringify(reloadableRuntimeSecret()));
    await expect(Promise.all(checks)).resolves.toEqual([true, true]);
    expect(resolveHeadlessSecret).toHaveBeenCalledTimes(1);
  });

  describe("headless provider command", () => {
    // A stand-in provider: `get <reference>` prints KOED_HOME/<reference>
    // after an optional delay, or exits 1 when the file is missing.
    const withProvider = async (
      files: Record<string, string>,
      run: (environment: NodeJS.ProcessEnv) => Promise<void>,
      delayMs = 0
    ) => {
      const home = mkdtempSync(join(tmpdir(), "koed-pds-provider-"));
      const script = join(home, "provider.mjs");
      writeFileSync(
        script,
        [
          'import { readFileSync } from "node:fs";',
          "const [, , operation, reference] = process.argv;",
          `setTimeout(() => {`,
          "  try {",
          '    if (operation !== "get") process.exit(2);',
          "    process.stdout.write(readFileSync(`${process.env.KOED_HOME}/${reference}`));",
          "  } catch { process.exit(1); }",
          `}, ${delayMs});`
        ].join("\n")
      );
      for (const [name, value] of Object.entries(files))
        writeFileSync(join(home, name), value);
      try {
        await run({
          PATH: process.env.PATH,
          KOED_HOME: home,
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: process.execPath,
          PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON: JSON.stringify([script]),
          PDS_RUNTIME_SECRET_REF: "pds-runtime"
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    };

    it("reads the runtime secret without blocking the event loop", async () => {
      await withProvider(
        { "pds-runtime": JSON.stringify(reloadableRuntimeSecret()) },
        async (environment) => {
          const provider =
            createReloadablePdsSecureKeyProviderFromEnvironment(environment);
          let timerRan = false;
          setTimeout(() => {
            timerRan = true;
          }, 10);
          await expect(provider?.isReady?.()).resolves.toBe(true);
          // A synchronous lookup would hold the event loop until the
          // provider exits, so this timer could not run first.
          expect(timerRan).toBe(true);
        },
        300
      );
    });

    it("reports not ready when the provider fails", async () => {
      await withProvider({}, async (environment) => {
        const provider =
          createReloadablePdsSecureKeyProviderFromEnvironment(environment);
        await expect(provider?.isReady?.()).resolves.toBe(false);
      });
    });

    it("rejects provider output over the secret size limit", async () => {
      await withProvider(
        { "pds-runtime": "x".repeat(2_000_001) },
        async (environment) => {
          const provider =
            createReloadablePdsSecureKeyProviderFromEnvironment(environment);
          await expect(provider?.isReady?.()).resolves.toBe(false);
        }
      );
    });
  });

  it.each([
    {
      sourceRuntime: "pi",
      sourceKind: "pi",
      sourceAdapterVersion: "pi-session-v1"
    },
    ...antigravitySourceAdapters
  ])(
    "builds an authenticated cumulative checkpoint for $sourceRuntime while the Session stays open",
    async (adapter) => {
      const secret = reloadableRuntimeSecret();
      const provider = createReloadablePdsSecureKeyProviderFromEnvironment(
        {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
          PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
        },
        { resolveHeadlessSecret: async () => JSON.stringify(secret) }
      );
      const context = await provider?.getSourceContext({
        userId: secret.userId,
        groupId: secret.groupId
      });
      if (!context) throw new Error("Expected a configured PDS source context");

      const input = {
        source: {
          groupDbId: "group-db",
          groupId: secret.groupId,
          sessionId: "session",
          logicalSessionId: "logical-session",
          externalSessionId: "native-session",
          forkedFromExternalThreadId: null,
          sourceRuntime: adapter.sourceRuntime,
          sourceAdapter: adapter.sourceKind,
          sourceAdapterVersion: adapter.sourceAdapterVersion,
          sourceCreatedAt: "2026-07-15T00:00:00.000Z",
          items: []
        },
        sourceSequence: "0",
        checkpoint: {
          version: "1" as const,
          ordinal: "0",
          previousClosureHash: null
        },
        items: [
          {
            sourceNativeItemId: "native-item",
            sequence: "0",
            sourceTimestamp: "2026-07-15T00:00:01.000Z",
            observedAt: "2026-07-15T00:00:02.000Z",
            actor: "assistant",
            type: "agent_message",
            content: "done",
            metadata: { sourceRole: "assistant" }
          }
        ]
      };
      const built = await context.buildCompletedTurnCheckpointPackage(input);
      if (adapter.sourceKind.startsWith("antigravity"))
        await expect(
          context.buildCompletedTurnCheckpointPackage({
            ...input,
            source: { ...input.source, sourceAdapterVersion: "pi-session-v1" }
          })
        ).rejects.toThrow("PDS checkpoint source runtime is unsupported");

      expect(built.package.header.packageId).toBeTruthy();
      expect(built.package.header.sourceManifestHash).toBe(
        built.sourceManifestHash
      );
      expect(built.manifest).toMatchObject({
        version: "4",
        profileTransition: null,
        profile: "cumulative_checkpoint",
        packageId: built.package.header.packageId,
        sourceClosureHash: built.sourceClosureHash
      });
      expect(built.manifest.sourceSession).toMatchObject({
        sourceRuntime: adapter.sourceRuntime,
        sourceAdapter: adapter.sourceKind,
        sourceAdapterVersion: adapter.sourceAdapterVersion
      });
      expect(built.package.packageDigest).toBe(
        pdsSessionPackageDigest({
          header: built.package.header,
          envelopes: built.package.envelopes,
          chunks: built.package.chunks
        })
      );
      expect(
        parseCanonicalPdsJson(
          serializePdsCheckpointSourceForEncryptedStorage({
            manifest: built.manifest,
            package: built.package
          })
        )
      ).toMatchObject({
        kind: "pds_checkpoint_source_v1",
        manifest: {
          packageId: built.package.header.packageId,
          sourceClosureHash: built.sourceClosureHash
        },
        package: {
          header: { packageId: built.package.header.packageId },
          packageDigest: built.package.packageDigest
        }
      });
    }
  );

  it("accepts the Codex app-server session adapter version for the Codex runtime", async () => {
    const secret = reloadableRuntimeSecret();
    const provider = createReloadablePdsSecureKeyProviderFromEnvironment(
      {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_SECRET_PROVIDER_COMMAND: "/operator/secret-provider",
        PDS_RUNTIME_SECRET_REF: "desktop-pds-ref"
      },
      { resolveHeadlessSecret: async () => JSON.stringify(secret) }
    );
    const context = await provider?.getSourceContext({
      userId: secret.userId,
      groupId: secret.groupId
    });
    if (!context) throw new Error("Expected a configured PDS source context");

    const built = await context.buildCompletedTurnCheckpointPackage({
      source: {
        groupDbId: "group-db",
        groupId: secret.groupId,
        sessionId: "session",
        logicalSessionId: "logical-session",
        externalSessionId: "native-session",
        forkedFromExternalThreadId: null,
        sourceRuntime: "codex",
        sourceAdapter: "codex",
        sourceAdapterVersion: "codex-app-server-v1",
        sourceCreatedAt: "2026-07-15T00:00:00.000Z",
        items: []
      },
      sourceSequence: "0",
      checkpoint: {
        version: "1",
        ordinal: "0",
        previousClosureHash: null
      },
      items: [
        {
          sourceNativeItemId: "native-item",
          sequence: "0",
          sourceTimestamp: "2026-07-15T00:00:01.000Z",
          observedAt: "2026-07-15T00:00:02.000Z",
          actor: "assistant",
          type: "agent_message",
          content: "done",
          metadata: { sourceRole: "assistant" }
        }
      ]
    });

    expect(built.package.header.packageId).toBeTruthy();
    expect(built.sourceManifestHash).toBe(
      built.package.header.sourceManifestHash
    );
  });
});
