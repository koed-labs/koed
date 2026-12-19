import { describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Logger } from "pino";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { MemorySourceRepository } from "@koed-labs/db";
import type { PdsSessionManifest, PdsSessionPackage } from "@koed-labs/shared";
import {
  canonicalizePdsJson,
  createPdsArtifactRecord,
  pdsArtifactCompatibilityHash,
  pdsPortableEmbeddingSourceHash,
  pdsPortableEmbeddingVectorHash,
  pdsPortableMemoryEmbeddingId,
  pdsPortableMemoryEmbeddingWorkIdentity,
  PDS_PROJECT_SELECTION_PROTOCOL,
  pdsProjectSelectionPackageId,
  signPdsProjectSelection,
  createPdsEncryptedPayloadPackage,
  createPdsSessionCheckpointManifest,
  createPdsSessionCheckpointPackage,
  createPdsSessionPackageRuntimeContext,
  pdsFinalizedTwoStageRecordHash,
  resolveSupportedEmbeddingModelConfig,
  signPdsRecord,
  verifyAndDecryptPdsSessionSourcePackage
} from "@koed-labs/shared";
import {
  createReloadablePdsWorkerRuntimeFromEnvironment,
  advancePdsReceivedSourceCursor,
  deliverPdsPackageDirect,
  materializePdsSession,
  pdsCheckpointMaterializationSource,
  rewrapPdsCheckpointSourceEnvelope,
  resolvePdsEmbeddingCapability,
  resolvePdsLifecycleAuthorizationPublicKey,
  resolvePdsPeerEndpoint,
  resolvePdsProviderRuntimeSecret,
  resolvePdsProviderRuntimeSecretAsync,
  PDS_WORKER_MISSING_SECRET_RECHECK_MS,
  validatePdsLifecycleStatementBinding
} from "./personal-device-sync-runtime.js";
import { createPdsLocalSyncService } from "./personal-device-sync-service.js";

describe("PDS received source cursors", () => {
  it.each([
    [undefined, "0", true],
    ["0", "1", true],
    ["2", "2", false],
    ["2", "1", false],
    ["9007199254740993", "9007199254740992", false]
  ] as const)(
    "continues an ACK at recorded cursor %s for source %s",
    async (current, next, advance) => {
      const client = {
        cursors: vi.fn(async () => ({
          cursors:
            current === undefined
              ? []
              : [{ originDeviceId: "origin", sequence: current }]
        })),
        advanceCursor: vi.fn(async () => ({}))
      };
      await advancePdsReceivedSourceCursor(client, "origin", next);
      expect(client.advanceCursor).toHaveBeenCalledTimes(advance ? 1 : 0);
      if (advance)
        expect(client.advanceCursor).toHaveBeenCalledWith("origin", next);
    }
  );
  it.each([
    {},
    { cursors: [{ originDeviceId: "origin", sequence: "-1" }] },
    {
      cursors: [
        { originDeviceId: "origin", sequence: "2" },
        { originDeviceId: "origin", sequence: "3" }
      ]
    }
  ])("rejects an invalid recorded cursor without writing", async (response) => {
    const client = {
      cursors: vi.fn(async () => response),
      advanceCursor: vi.fn()
    };
    await expect(
      advancePdsReceivedSourceCursor(client, "origin", "1")
    ).rejects.toThrow("PdsCryptoCursorError");
    expect(client.advanceCursor).not.toHaveBeenCalled();
  });
});

const testRelayId = (value: string): string =>
  createHash("sha256")
    .update(value)
    .digest()
    .subarray(0, 16)
    .toString("base64url");

const testKeyPair = (type: "ed25519" | "x25519") => {
  const pair =
    type === "ed25519"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("x25519");
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x?: unknown };
  const privateJwk = pair.privateKey.export({ format: "jwk" }) as {
    d?: unknown;
  };
  if (typeof publicJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw new Error("test key export failed");
  }
  return {
    privateKey: pair.privateKey,
    publicKey: publicJwk.x,
    privateSeed: privateJwk.d
  };
};

const testMembershipCertificate = (input: {
  authorityPrivateKey: KeyObject;
  authorityKeyId: string;
  groupId: string;
  authorityHead: string;
  deviceId: string;
  signingKeyId: string;
  signingPublicKey: string;
  kemKeyId: string;
  kemPublicKey: string;
  epoch: string;
  statementSequence: string;
  issuedAt: string;
  expiresAt: string;
}): string => {
  const unsigned = {
    protocol: "koed/pds/v1",
    groupId: input.groupId,
    deviceId: input.deviceId,
    deviceSigningKeyId: input.signingKeyId,
    deviceSigningPublicKey: input.signingPublicKey,
    deviceKemKeyId: input.kemKeyId,
    deviceKemPublicKey: input.kemPublicKey,
    epoch: input.epoch,
    operationFamilies: ["pds_relay"],
    statementSequence: input.statementSequence,
    statementHash: input.authorityHead,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt
  };
  return canonicalizePdsJson({
    ...unsigned,
    authoritySignature: {
      keyId: input.authorityKeyId,
      signature: signPdsRecord(
        "membership-certificate",
        unsigned,
        input.authorityPrivateKey
      )
    }
  });
};

function inboundDevices() {
  const authority = testKeyPair("ed25519");
  const groupId = testRelayId("selection_group");
  const authorityKeyId = testRelayId("selection_authority");
  const head = Buffer.alloc(32, 9).toString("base64url");
  const devices = ["source", "receiver"].map((name) => {
    const signing = testKeyPair("ed25519");
    const kem = testKeyPair("x25519");
    const deviceId = testRelayId(name);
    const signingKeyId = testRelayId(`${name}_signing`);
    const kemKeyId = testRelayId(`${name}_kem`);
    const certificate = testMembershipCertificate({
      authorityPrivateKey: authority.privateKey,
      authorityKeyId,
      groupId,
      authorityHead: head,
      deviceId,
      signingKeyId,
      signingPublicKey: signing.publicKey,
      kemKeyId,
      kemPublicKey: kem.publicKey,
      epoch: "1",
      statementSequence: "1",
      issuedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    });
    return { deviceId, signingKeyId, signing, kemKeyId, kem, certificate };
  });
  const [source, receiver] = devices as [
    (typeof devices)[number],
    (typeof devices)[number]
  ];
  const certificates = devices.map((device) => device.certificate);
  const authorRuntime = createPdsSessionPackageRuntimeContext({
    authorityPublicKey: authority.publicKey,
    authorityKeyId,
    groupId,
    authorityHead: head,
    currentEpoch: "1",
    servingCertificate: source.certificate,
    recipientCertificate: source.certificate,
    recipientCertificates: certificates
  });
  const secret = {
    version: 1 as const,
    userId: "owner",
    relayUrl: "https://relay.example",
    groupId,
    device: {
      id: receiver.deviceId,
      originDeploymentId: "receiver_deployment",
      signingKeyId: receiver.signingKeyId,
      signingPrivateSeed: receiver.signing.privateSeed,
      kemKeyId: receiver.kemKeyId,
      kemPrivateSeed: receiver.kem.privateSeed
    },
    authority: { keyId: authorityKeyId, publicKey: authority.publicKey, head },
    recovery: {
      signingKeyId: testRelayId("recovery"),
      signingPublicKey: authority.publicKey
    },
    certificate: receiver.certificate,
    recipientCertificates: certificates,
    groupSecrets: {
      currentEpoch: "1",
      contentKey: Buffer.alloc(32, 1).toString("base64url"),
      sourceFingerprintKey: Buffer.alloc(32, 2).toString("base64url"),
      tombstoneFloorKey: Buffer.alloc(32, 3).toString("base64url"),
      projectAliasKey: Buffer.alloc(32, 4).toString("base64url")
    }
  };
  return { groupId, source, authorRuntime, secret };
}

function inboundPayload(
  { groupId, source, authorRuntime, secret }: ReturnType<typeof inboundDevices>,
  value: unknown,
  artifactId?: string
) {
  const plaintext = canonicalizePdsJson(value);
  const hash = createHash("sha256").update(plaintext).digest("base64url");
  const transportId = Buffer.alloc(32, 6).toString("base64url");
  const packageId =
    artifactId ?? pdsProjectSelectionPackageId(hash, transportId);
  const pkg = createPdsEncryptedPayloadPackage({
    runtime: authorRuntime,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    servingSigningPrivateKey: source.signing.privateKey,
    transportId,
    packageId,
    manifestHash: hash,
    originDeviceId: source.deviceId,
    contentEpoch: "1",
    plaintext
  });
  expect(canonicalizePdsJson(pkg)).not.toContain("gr_private_repository");
  const appendVerified = vi.fn().mockResolvedValue({ inserted: true });
  const importPdsPortableArtifact = vi
    .fn()
    .mockResolvedValue({ state: "ready" });
  const repository = {
    importPdsPortableArtifact,
    applyPdsDeletionFloors: vi.fn().mockResolvedValue(undefined),
    getPdsInboundTransport: vi.fn().mockResolvedValue(pkg.header.transportId),
    personalProjectSelections: { appendVerified },
    personalConfiguration: {},
    createCapturedSession: vi.fn()
  } as unknown as MemorySourceRepository;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      const body = path.endsWith("/configuration-capabilities")
        ? { accepted: true }
        : path.endsWith("/lifecycle")
          ? { deletion_floors: [] }
          : path.includes("/chunks/")
            ? { chunk: pkg.chunks[Number(path.split("/").at(-1))]! }
            : {
                header: pkg.header,
                envelopes: pkg.envelopes,
                transport: { relayAcceptedAt: new Date().toISOString() }
              };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    })
  );
  const runtime = createReloadablePdsWorkerRuntimeFromEnvironment({
    repository,
    environment: {
      KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
      PDS_SECRET_PROVIDER: "headless"
    },
    resolveSecret: () => secret,
    envelopeEncryptionProvider: {
      encrypt: vi.fn().mockResolvedValue({ ciphertext: "fixture" })
    } as never
  })!;
  const work = {
    workerId: "worker",
    inboxId: "inbox",
    groupId,
    packageId,
    sourceManifestHash: hash
  };
  return {
    repository,
    runtime,
    work,
    appendVerified,
    importPdsPortableArtifact
  };
}

it("imports authenticated encrypted Project configuration without a Session and retries storage failures", async () => {
  const devices = inboundDevices();
  const { groupId, source } = devices;
  const selection = signPdsProjectSelection(
    {
      protocol: PDS_PROJECT_SELECTION_PROTOCOL,
      groupId,
      associationId: "association",
      selectionId: "selection",
      revisionId: "revision",
      authorDeviceId: source.deviceId,
      authorSigningKeyId: source.signingKeyId,
      replaces: [],
      operation: { kind: "set", anchorFingerprint: "gr_private_repository" }
    },
    source.signing.privateKey
  );
  try {
    const { repository, runtime, work, appendVerified } = inboundPayload(
      devices,
      selection
    );
    expect(await runtime.heartbeatGroups?.()).toEqual([groupId]);
    await runtime.refreshPeerRoutes?.();
    await runtime.refreshPeerRoutes?.();
    const capabilityPosts = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) =>
          new URL(String(url)).pathname.endsWith("/configuration-capabilities")
        );
    expect(capabilityPosts()).toHaveLength(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    try {
      await runtime.refreshPeerRoutes?.();
      expect(capabilityPosts()).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
    expect(await runtime.materialize(work)).toMatchObject({
      kind: "project_selection",
      userId: "owner",
      originDeviceId: source.deviceId
    });
    expect(appendVerified).toHaveBeenCalledWith({
      userId: "owner",
      record: selection
    });
    expect(repository.createCapturedSession).not.toHaveBeenCalled();
    appendVerified.mockRejectedValueOnce(new Error("storage_unavailable"));
    await expect(runtime.materialize(work)).rejects.toThrow(
      "storage_unavailable"
    );
    await expect(
      runtime.materialize({ ...work, groupId: testRelayId("other_group") })
    ).rejects.toThrow("PdsCryptoProjectSelectionError");
    await expect(
      runtime.materialize({
        ...work,
        packageId: Buffer.alloc(32, 8).toString("base64url")
      })
    ).rejects.toThrow("PdsCryptoProjectSelectionError");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["qwen3-0.6b", "qwen3-0.6b-mlx-8bit"])(
  "delivers signed encrypted %s embeddings to the verified artifact importer",
  async (key) => {
    const devices = inboundDevices();
    const { groupId, source } = devices;
    const model = resolveSupportedEmbeddingModelConfig(key);
    const contract = {
      artifactClass: "memory_embedding/v1" as const,
      modelKey: model.key,
      embeddingVersion: model.key,
      modelArtifactHash: model.defaultArtifactSha256,
      dimensions: String(model.dimensions),
      tokenizer: model.tokenizer,
      inputTransform: model.inputTransform,
      pooling: model.pooling,
      normalization: model.normalization
    };
    const digest = (text: string) =>
      createHash("sha256").update(text).digest("base64url");
    const sourceText = "Peer memory";
    const vector = Array.from({ length: model.dimensions }, (_, i) =>
      i === 0 ? "1" : "0"
    );
    const identity = {
      logicalSourceType: "memory_event" as const,
      logicalSourceId: digest("event"),
      sourceContentHash: digest("content")
    };
    const binding = {
      ...identity,
      canonicalSourceTextHash: digest(sourceText)
    };
    const compatibilityContractHash = pdsArtifactCompatibilityHash(contract);
    const chunk = {
      ...binding,
      sourceChunkIndex: "0",
      sourceChunkCount: "1",
      vectorHash: pdsPortableEmbeddingVectorHash(vector)
    };
    const artifact = createPdsArtifactRecord({
      groupId,
      workIdentity: pdsPortableMemoryEmbeddingWorkIdentity({
        ...identity,
        compatibilityContractHash
      }),
      sourcePackageId: digest("package"),
      sourceManifestHash: digest("manifest"),
      sourceFingerprint: digest("source"),
      sourceClosureHash: digest("closure"),
      producerDeviceId: source.deviceId,
      producerSigningKeyId: source.signingKeyId,
      claimGeneration: "1",
      compatibilityContract: contract,
      payload: {
        artifactClass: "memory_embedding/v1",
        items: [
          {
            ...chunk,
            logicalEmbeddingId: pdsPortableMemoryEmbeddingId({
              ...chunk,
              compatibilityContractHash
            }),
            sourceHash: pdsPortableEmbeddingSourceHash(binding),
            sourceText,
            sourceTextHash: digest(sourceText),
            vector
          }
        ]
      },
      createdAt: new Date().toISOString(),
      producerSigningPrivateKey: source.signing.privateKey
    });
    try {
      const id = artifact.manifest.artifactId;
      const { runtime, work, importPdsPortableArtifact } = inboundPayload(
        devices,
        artifact,
        id
      );
      await runtime.heartbeatGroups?.();
      expect(await runtime.materialize(work)).toMatchObject({
        kind: "artifact",
        artifactState: "ready",
        originDeviceId: source.deviceId
      });
      expect(importPdsPortableArtifact).toHaveBeenCalledWith(
        expect.objectContaining({
          record: artifact,
          transportManifestHash: work.sourceManifestHash,
          userId: "owner"
        })
      );
      await expect(
        runtime.materialize({ ...work, sourceManifestHash: digest("wrong") })
      ).rejects.toThrow("PdsCryptoIdentityError");
      expect(importPdsPortableArtifact).toHaveBeenCalledTimes(1);
      const tampered = structuredClone(artifact);
      tampered.manifest.producerSignature = Buffer.alloc(64, 0).toString(
        "base64url"
      );
      const forged = inboundPayload(devices, tampered, id);
      await forged.runtime.heartbeatGroups?.();
      await expect(forged.runtime.materialize(forged.work)).rejects.toThrow(
        "signature"
      );
      expect(forged.importPdsPortableArtifact).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

describe("PDS direct package delivery", () => {
  const pkg = {
    header: {
      transportId: Buffer.alloc(32, 1).toString("base64url")
    }
  } as PdsSessionPackage;

  const client = (input: {
    state?: "committed" | "acked";
    transportId?: string;
    receipt?: string | null;
  }) => ({
    upload: vi.fn().mockResolvedValue({
      transportId: input.transportId ?? pkg.header.transportId,
      deliveryState: input.state ?? "acked"
    }),
    waitForWake: vi.fn().mockResolvedValue(undefined),
    peerReceipt: vi
      .fn()
      .mockResolvedValue(
        input.receipt === undefined ? "signed-ack" : input.receipt
      )
  });

  it("requires every selected peer to return a verified materialization receipt", async () => {
    const ready = client({ state: "acked" });
    const waiting = client({ state: "committed" });
    const verifyReceipt = vi.fn();

    await expect(
      deliverPdsPackageDirect({
        pkg,
        clients: new Map([
          ["device-a", ready],
          ["device-b", waiting]
        ]),
        verifyReceipt,
        receiptSignal: () => new AbortController().signal
      })
    ).resolves.toBe(true);

    expect(ready.waitForWake).not.toHaveBeenCalled();
    expect(waiting.waitForWake).toHaveBeenCalledWith(expect.any(AbortSignal), [
      pkg.header.transportId
    ]);
    expect(verifyReceipt).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: "no complete route set",
      clients: null,
      verifyReceipt: vi.fn()
    },
    {
      label: "wrong committed transport",
      clients: new Map([
        [
          "device-a",
          client({ transportId: Buffer.alloc(32, 2).toString("base64url") })
        ]
      ]),
      verifyReceipt: vi.fn()
    },
    {
      label: "missing recipient receipt",
      clients: new Map([["device-a", client({ receipt: null })]]),
      verifyReceipt: vi.fn()
    },
    {
      label: "invalid recipient receipt",
      clients: new Map([["device-a", client({})]]),
      verifyReceipt: vi.fn(() => {
        throw new Error("invalid receipt");
      })
    }
  ])(
    "falls back to the relay for $label",
    async ({ clients, verifyReceipt }) => {
      await expect(
        deliverPdsPackageDirect({ pkg, clients, verifyReceipt })
      ).resolves.toBe(false);
    }
  );
});

describe("PDS checkpoint transport rewrap", () => {
  it("rewraps the retained signed manifest for current recipients and leaves V1 transport bytes on the legacy path", () => {
    const authority = testKeyPair("ed25519");
    const origin = testKeyPair("ed25519");
    const oldOriginKem = testKeyPair("x25519");
    const oldRecipientKem = testKeyPair("x25519");
    const joiningSigning = testKeyPair("ed25519");
    const joiningKem = testKeyPair("x25519");
    const newOriginKem = testKeyPair("x25519");
    const groupId = testRelayId("checkpoint-group");
    const authorityKeyId = testRelayId("checkpoint-authority");
    const oldAuthorityHead = Buffer.alloc(32, 3).toString("base64url");
    const newAuthorityHead = Buffer.alloc(32, 4).toString("base64url");
    const originDeviceId = testRelayId("checkpoint-origin-device");
    const originSigningKeyId = testRelayId("checkpoint-origin-signing");
    const oldOriginCertificate = testMembershipCertificate({
      authorityPrivateKey: authority.privateKey,
      authorityKeyId,
      groupId,
      authorityHead: oldAuthorityHead,
      deviceId: originDeviceId,
      signingKeyId: originSigningKeyId,
      signingPublicKey: origin.publicKey,
      kemKeyId: testRelayId("checkpoint-origin-kem-old"),
      kemPublicKey: oldOriginKem.publicKey,
      epoch: "1",
      statementSequence: "1",
      issuedAt: "2026-09-14T00:00:00.000Z",
      expiresAt: "2026-09-19T00:00:00.000Z"
    });
    const oldRecipientCertificate = testMembershipCertificate({
      authorityPrivateKey: authority.privateKey,
      authorityKeyId,
      groupId,
      authorityHead: oldAuthorityHead,
      deviceId: testRelayId("checkpoint-recipient-old"),
      signingKeyId: testRelayId("checkpoint-recipient-old-signing"),
      signingPublicKey: testKeyPair("ed25519").publicKey,
      kemKeyId: testRelayId("checkpoint-recipient-old-kem"),
      kemPublicKey: oldRecipientKem.publicKey,
      epoch: "1",
      statementSequence: "1",
      issuedAt: "2026-09-14T00:00:00.000Z",
      expiresAt: "2026-09-19T00:00:00.000Z"
    });
    const oldRuntime = createPdsSessionPackageRuntimeContext({
      authorityPublicKey: authority.publicKey,
      authorityKeyId,
      groupId,
      authorityHead: oldAuthorityHead,
      currentEpoch: "1",
      servingCertificate: oldOriginCertificate,
      recipientCertificate: oldRecipientCertificate,
      recipientCertificates: [oldRecipientCertificate],
      now: new Date("2026-09-15T00:00:00.000Z")
    });
    const sourceSession = {
      logicalSessionId: "logical-checkpoint-session",
      externalSessionId: "codex-checkpoint-session",
      sourceAdapter: "codex",
      sourceAdapterVersion: "codex-transcript-v1",
      sourceRuntime: "codex" as const,
      captureMethod: "transcript" as const,
      sourceCreatedAt: "2026-09-15T00:00:00.000Z"
    };
    const manifest = createPdsSessionCheckpointManifest({
      runtime: oldRuntime,
      originDeploymentId: testRelayId("checkpoint-origin-deployment"),
      sourceSequence: "1",
      sourceNativeSessionId: sourceSession.externalSessionId,
      contentEpoch: "1",
      sourceSession,
      checkpoint: { version: "1", ordinal: "0", previousClosureHash: null },
      terminalCursor: "1",
      items: [
        {
          sourceNativeItemId: "item-0",
          sequence: "0",
          sourceTimestamp: "2026-09-15T00:00:00.000Z",
          observedAt: "2026-09-15T00:00:00.100Z",
          actor: "assistant",
          type: "message",
          content: "completed turn",
          metadata: { sourceRole: "assistant" }
        }
      ],
      sourceFingerprintKey: Buffer.alloc(32, 5),
      tombstoneFloorKey: Buffer.alloc(32, 6),
      originSigningPrivateKey: origin.privateKey
    });
    const originalPackage = createPdsSessionCheckpointPackage({
      runtime: oldRuntime,
      expiresAt: "2026-09-16T00:00:00.000Z",
      servingSigningPrivateKey: origin.privateKey,
      manifest
    });

    const joiningDeviceId = testRelayId("checkpoint-recipient-joined");
    const newOriginCertificate = testMembershipCertificate({
      authorityPrivateKey: authority.privateKey,
      authorityKeyId,
      groupId,
      authorityHead: newAuthorityHead,
      deviceId: originDeviceId,
      signingKeyId: originSigningKeyId,
      signingPublicKey: origin.publicKey,
      kemKeyId: testRelayId("checkpoint-origin-kem-new"),
      kemPublicKey: newOriginKem.publicKey,
      epoch: "2",
      statementSequence: "2",
      issuedAt: "2026-09-21T00:00:00.000Z",
      expiresAt: "2026-09-26T00:00:00.000Z"
    });
    const joiningCertificate = testMembershipCertificate({
      authorityPrivateKey: authority.privateKey,
      authorityKeyId,
      groupId,
      authorityHead: newAuthorityHead,
      deviceId: joiningDeviceId,
      signingKeyId: testRelayId("checkpoint-recipient-joined-signing"),
      signingPublicKey: joiningSigning.publicKey,
      kemKeyId: testRelayId("checkpoint-recipient-joined-kem"),
      kemPublicKey: joiningKem.publicKey,
      epoch: "2",
      statementSequence: "2",
      issuedAt: "2026-09-21T00:00:00.000Z",
      expiresAt: "2026-09-26T00:00:00.000Z"
    });
    const currentRuntime = createPdsSessionPackageRuntimeContext({
      authorityPublicKey: authority.publicKey,
      authorityKeyId,
      groupId,
      authorityHead: newAuthorityHead,
      currentEpoch: "2",
      servingCertificate: newOriginCertificate,
      recipientCertificate: joiningCertificate,
      recipientCertificates: [joiningCertificate],
      historicalOriginCertificates: [oldOriginCertificate],
      now: new Date("2026-09-22T00:00:00.000Z")
    });
    const plaintext = canonicalizePdsJson({
      kind: "pds_checkpoint_source_v1",
      manifest,
      package: originalPackage
    });
    const expectedSourceManifestHash =
      originalPackage.header.sourceManifestHash;
    const rewrapped = rewrapPdsCheckpointSourceEnvelope({
      plaintext,
      runtime: currentRuntime,
      servingSigningPrivateKey: origin.privateKey,
      expiresAt: "2026-09-23T00:00:00.000Z",
      expectedGroupId: groupId,
      expectedPackageId: manifest.packageId,
      expectedSourceManifestHash
    });

    expect(rewrapped).not.toBeNull();
    expect(rewrapped!.header.transportId).not.toBe(
      originalPackage.header.transportId
    );
    expect(rewrapped!.header.recipientEpoch).toBe("2");
    expect(rewrapped!.header.contentEpoch).toBe("1");
    expect(rewrapped!.header.intendedRecipientSnapshot).toEqual([
      joiningDeviceId
    ]);
    expect(rewrapped!.header.packageId).toBe(manifest.packageId);
    expect(rewrapped!.header.sourceManifestHash).toBe(
      expectedSourceManifestHash
    );
    expect(() =>
      rewrapPdsCheckpointSourceEnvelope({
        plaintext,
        runtime: currentRuntime,
        servingSigningPrivateKey: origin.privateKey,
        expiresAt: "2026-09-23T00:00:00.000Z",
        expectedGroupId: groupId,
        expectedPackageId: manifest.packageId,
        expectedSourceManifestHash: testRelayId("wrong-source-manifest")
      })
    ).toThrow("PdsCryptoIdentityError");
    expect(
      rewrapPdsCheckpointSourceEnvelope({
        plaintext: canonicalizePdsJson(originalPackage),
        runtime: currentRuntime,
        servingSigningPrivateKey: origin.privateKey,
        expiresAt: "2026-09-23T00:00:00.000Z",
        expectedGroupId: groupId,
        expectedPackageId: manifest.packageId,
        expectedSourceManifestHash
      })
    ).toBeNull();

    const recovered = verifyAndDecryptPdsSessionSourcePackage(
      canonicalizePdsJson(rewrapped),
      {
        runtime: currentRuntime,
        recipientKemPrivateKey: joiningKem.privateSeed,
        now: new Date("2026-09-22T00:00:00.000Z")
      }
    );
    expect(recovered).toEqual(manifest);
    expect(recovered.originSignature).toEqual(manifest.originSignature);
  });
});

describe("PDS peer endpoint discovery", () => {
  it("reads a strict Desktop-published endpoint record dynamically", () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-worker-peer-"));
    try {
      mkdirSync(resolve(koedHome, "run"), { recursive: true });
      writeFileSync(
        resolve(koedHome, "run", "pds-peer-endpoint.json"),
        JSON.stringify({
          version: 1,
          endpointUrl: "http://192.168.1.20:3310/pds"
        })
      );
      expect(resolvePdsPeerEndpoint({ KOED_HOME: koedHome })).toBe(
        "http://192.168.1.20:3310/pds"
      );
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });

  it("fails closed for malformed records and public plaintext endpoints", () => {
    const koedHome = mkdtempSync(resolve(tmpdir(), "koed-worker-peer-"));
    try {
      mkdirSync(resolve(koedHome, "run"), { recursive: true });
      writeFileSync(
        resolve(koedHome, "run", "pds-peer-endpoint.json"),
        JSON.stringify({
          version: 1,
          endpointUrl: "http://public.example/pds",
          injected: true
        })
      );
      expect(resolvePdsPeerEndpoint({ KOED_HOME: koedHome })).toBeNull();
    } finally {
      rmSync(koedHome, { recursive: true, force: true });
    }
  });
});

describe("PDS semantic capability", () => {
  const model = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
  const modelArtifactHash = model.defaultArtifactSha256;

  it("distinguishes GGUF and MLX capabilities on same-width peers", () => {
    const mlx = resolveSupportedEmbeddingModelConfig("qwen3-0.6b-mlx-8bit");
    const check = (configured: typeof model, actual: typeof model) =>
      resolvePdsEmbeddingCapability({
        model: configured,
        modelArtifactHash: configured.defaultArtifactSha256,
        status: {
          enabled: true,
          healthy: true,
          model: actual.key,
          dimensions: actual.dimensions
        }
      });
    expect(check(model, mlx).readiness).toBe("unavailable");
    expect(check(mlx, model).readiness).toBe("unavailable");
    expect(check(mlx, mlx).readiness).toBe("ready");
    expect(check(mlx, mlx).compatibilityContractHash).not.toBe(
      check(model, model).compatibilityContractHash
    );
  });
  it("advertises readiness only for the exact healthy embedding runtime", () => {
    const capability = resolvePdsEmbeddingCapability({
      model,
      modelArtifactHash,
      status: {
        enabled: true,
        healthy: true,
        model: model.key,
        dimensions: model.dimensions
      }
    });

    expect(capability).toEqual({
      contract: {
        artifactClass: "memory_embedding/v1",
        modelKey: model.key,
        modelArtifactHash,
        dimensions: String(model.dimensions),
        tokenizer: model.tokenizer,
        inputTransform: model.inputTransform,
        pooling: model.pooling,
        normalization: model.normalization,
        embeddingVersion: model.key
      },
      compatibilityContractHash: expect.any(String),
      readiness: "ready"
    });
  });

  it.each([
    {
      label: "unhealthy",
      status: {
        enabled: true,
        healthy: false,
        model: model.key,
        dimensions: model.dimensions
      }
    },
    {
      label: "wrong model",
      status: {
        enabled: true,
        healthy: true,
        model: "other-model",
        dimensions: model.dimensions
      }
    },
    {
      label: "wrong dimensions",
      status: {
        enabled: true,
        healthy: true,
        model: model.key,
        dimensions: model.dimensions / 2
      }
    }
  ])("advertises unavailable for a $label runtime", ({ status }) => {
    expect(
      resolvePdsEmbeddingCapability({
        model,
        modelArtifactHash,
        status
      }).readiness
    ).toBe("unavailable");
  });
});

describe("PDS session materialization", () => {
  it("resolves recovery-root lifecycle authorization without a membership certificate", () => {
    const secret = {
      recovery: {
        signingKeyId: "recovery-signing",
        signingPublicKey: "recovery-public"
      },
      recipientCertificates: []
    } as never;

    expect(
      resolvePdsLifecycleAuthorizationPublicKey(secret, "recovery-signing")
    ).toBe("recovery-public");
    expect(() =>
      resolvePdsLifecycleAuthorizationPublicKey(secret, "unknown-signing")
    ).toThrow("PdsCryptoAuthorityError");
  });

  it("binds a lifecycle record to the exact committed statement", () => {
    const lifecycleRecord = {
      draft: {
        statementHash: "prior-head",
        deletionFloorToken: "floor"
      },
      authorization: { signerKeyId: "device", signature: "signature" },
      authority: { keyId: "authority", signature: "signature" }
    };
    const lifecycleHash = pdsFinalizedTwoStageRecordHash(
      lifecycleRecord as never
    );
    const statement = {
      draft: {
        kind: "tombstone",
        previousHash: "prior-head",
        body: {
          tombstoneHash: lifecycleHash,
          deletionFloorToken: "floor"
        }
      }
    };

    expect(() =>
      validatePdsLifecycleStatementBinding(
        "tombstone",
        lifecycleRecord,
        statement
      )
    ).not.toThrow();
    expect(() =>
      validatePdsLifecycleStatementBinding("tombstone", lifecycleRecord, {
        draft: {
          ...statement.draft,
          body: {
            ...statement.draft.body,
            tombstoneHash: "another-valid-record"
          }
        }
      })
    ).toThrow("PdsCryptoAuthorityError");
  });

  it("binds conflict resolution to its exact finalized control", () => {
    const lifecycleRecord = {
      draft: {
        statementHash: "prior-head",
        sourceFingerprint: "fingerprint",
        selectedClosureHash: "selected",
        resolution: "select"
      },
      authorization: { signerKeyId: "device", signature: "signature" },
      authority: { keyId: "authority", signature: "signature" }
    };
    const statement = {
      draft: {
        kind: "resolve-conflict",
        previousHash: "prior-head",
        body: {
          resolutionHash: pdsFinalizedTwoStageRecordHash(
            lifecycleRecord as never
          ),
          sourceFingerprint: "fingerprint",
          selectedClosureHash: "selected",
          resolution: "select"
        }
      }
    };

    expect(() =>
      validatePdsLifecycleStatementBinding(
        "resolve-conflict",
        lifecycleRecord,
        statement
      )
    ).not.toThrow();
    expect(() =>
      validatePdsLifecycleStatementBinding(
        "resolve-conflict",
        {
          ...lifecycleRecord,
          draft: { ...lifecycleRecord.draft, issuedAt: "later" }
        },
        statement
      )
    ).toThrow("PdsCryptoAuthorityError");
  });

  it("adopts a replaced secure runtime between reconciliation cycles", async () => {
    const runtimeA = {
      heartbeatGroups: vi.fn().mockResolvedValue(["group-a"]),
      poll: vi.fn().mockResolvedValue([]),
      publish: vi.fn(),
      materialize: vi.fn()
    };
    const runtimeB = {
      heartbeatGroups: vi.fn().mockResolvedValue(["group-b"]),
      poll: vi.fn().mockResolvedValue([]),
      publish: vi.fn(),
      materialize: vi.fn()
    };
    const secret = {
      version: 1 as const,
      userId: "user",
      relayUrl: "https://relay.example",
      groupId: "group-a",
      device: {
        id: "device",
        originDeploymentId: "deployment",
        signingKeyId: "signing",
        signingPrivateSeed: "signing-seed",
        kemKeyId: "kem",
        kemPrivateSeed: "kem-seed"
      },
      authority: { keyId: "authority", publicKey: "public", head: "head-a" },
      recovery: {
        signingKeyId: "recovery-signing",
        signingPublicKey: "recovery-public"
      },
      certificate: "certificate-a",
      recipientCertificates: [],
      groupSecrets: {
        currentEpoch: "1",
        contentKey: "content",
        sourceFingerprintKey: "fingerprint",
        tombstoneFloorKey: "floor",
        projectAliasKey: "project"
      }
    };
    let available = true;
    const createRuntime = vi
      .fn()
      .mockReturnValueOnce(runtimeA)
      .mockReturnValueOnce(runtimeB);
    const runtime = createReloadablePdsWorkerRuntimeFromEnvironment({
      repository: {} as MemorySourceRepository,
      envelopeEncryptionProvider: {} as never,
      environment: {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless"
      },
      resolveSecret: () => (available ? secret : null),
      createRuntime
    });

    expect(runtime).not.toBeNull();
    if (!runtime) throw new Error("Expected a configured PDS runtime");
    expect(await runtime.heartbeatGroups?.()).toEqual(["group-a"]);
    secret.authority.head = "head-b";
    await runtime.poll();
    expect(runtimeA.poll).toHaveBeenCalledOnce();
    expect(runtimeB.poll).not.toHaveBeenCalled();

    expect(await runtime.heartbeatGroups?.()).toEqual(["group-b"]);
    await runtime.poll();
    expect(runtimeB.poll).toHaveBeenCalledOnce();

    available = false;
    expect(await runtime.heartbeatGroups?.()).toEqual([]);
    await expect(runtime.poll()).rejects.toThrow(
      "PdsSecureRuntimeUnavailableError"
    );
  });

  it("checks a missing runtime secret once per window, then adopts a new pairing", async () => {
    let clock = 1_000;
    let secret: object | null = null;
    const resolveSecret = vi.fn(() => secret);
    const pairedRuntime = {
      heartbeatGroups: vi.fn().mockResolvedValue(["group-a"]),
      poll: vi.fn().mockResolvedValue([]),
      publish: vi.fn(),
      materialize: vi.fn()
    };
    const runtime = createReloadablePdsWorkerRuntimeFromEnvironment({
      repository: {} as MemorySourceRepository,
      envelopeEncryptionProvider: {} as never,
      environment: {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless"
      },
      resolveSecret: resolveSecret as never,
      createRuntime: () => pairedRuntime as never,
      now: () => clock
    });
    if (!runtime) throw new Error("Expected a configured PDS runtime");

    expect(await runtime.heartbeatGroups?.()).toEqual([]);
    await runtime.waitForWake?.(new AbortController().signal);
    expect(await runtime.heartbeatGroups?.()).toEqual([]);
    // An unpaired device does not start a provider process every cycle.
    expect(resolveSecret).toHaveBeenCalledTimes(1);

    secret = { pairing: "new" };
    clock += PDS_WORKER_MISSING_SECRET_RECHECK_MS;
    expect(await runtime.heartbeatGroups?.()).toEqual(["group-a"]);
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    // A present secret is read every cycle so a replacement is adopted.
    expect(await runtime.heartbeatGroups?.()).toEqual(["group-a"]);
    expect(resolveSecret).toHaveBeenCalledTimes(3);
  });

  it.each(["cached", "in-flight", "reconnect"])(
    "adopts pairing after a %s missing-secret read without another wake",
    async (mode) => {
      vi.useFakeTimers();
      let secret: object | null = null;
      let finishLookup!: (value: null) => void;
      const resolveSecret = vi.fn(async () => secret);
      if (mode === "in-flight")
        resolveSecret.mockImplementationOnce(
          () =>
            new Promise<null>((resolve) => {
              finishLookup = resolve;
            })
        );
      const pairedHeartbeat = vi.fn(async () => []);
      const createRuntime = vi.fn(() => ({ heartbeatGroups: pairedHeartbeat }));
      const repository = {
        getPdsLocalSyncWakeAt: vi.fn(async () => null)
      } as unknown as MemorySourceRepository;
      const runtime = createReloadablePdsWorkerRuntimeFromEnvironment({
        repository,
        envelopeEncryptionProvider: {} as never,
        environment: {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless"
        },
        resolveSecret: resolveSecret as never,
        createRuntime: createRuntime as never
      });
      if (!runtime) throw new Error("Expected a configured PDS runtime");
      const wakeClient = Object.assign(new EventEmitter(), {
        query: vi.fn(async () => undefined),
        release: vi.fn()
      });
      const logger = { warn: vi.fn() };
      const service = createPdsLocalSyncService({
        repository,
        secureRuntime: runtime,
        wakePool: { connect: async () => wakeClient },
        logger: logger as unknown as Logger
      });
      try {
        service.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(resolveSecret).toHaveBeenCalledOnce();
        wakeClient.emit("notification", {
          channel: "koed_pds_local_sync",
          payload: "group_reconciled"
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(resolveSecret).toHaveBeenCalledOnce();
        secret = { pairing: "new" };
        if (mode === "reconnect") {
          wakeClient.emit("error", new Error("connection lost"));
          await vi.advanceTimersByTimeAsync(250);
        } else {
          wakeClient.emit("notification", {
            channel: "koed_pds_local_sync",
            payload: "desktop_runtime_updated"
          });
          if (mode === "in-flight") finishLookup(null);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(createRuntime).toHaveBeenCalledOnce();
        expect(createRuntime).toHaveBeenCalledWith(expect.anything(), secret);
        expect(pairedHeartbeat).toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
        const reads = resolveSecret.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(resolveSecret).toHaveBeenCalledTimes(reads);
      } finally {
        await service.stop();
        vi.useRealTimers();
      }
    }
  );

  it("shares one provider read between concurrent cycle calls", async () => {
    let release!: (value: null) => void;
    const resolveSecret = vi.fn(
      () =>
        new Promise<null>((resolvePromise) => {
          release = resolvePromise;
        })
    );
    const runtime = createReloadablePdsWorkerRuntimeFromEnvironment({
      repository: {} as MemorySourceRepository,
      envelopeEncryptionProvider: {} as never,
      environment: {
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless"
      },
      resolveSecret,
      createRuntime: vi.fn()
    });
    if (!runtime) throw new Error("Expected a configured PDS runtime");
    const { heartbeatGroups, waitForWake } = runtime;
    if (!heartbeatGroups || !waitForWake)
      throw new Error("Expected reloadable cycle methods");
    const calls = [
      heartbeatGroups(),
      waitForWake(new AbortController().signal)
    ];
    release(null);
    await Promise.all(calls);
    expect(resolveSecret).toHaveBeenCalledTimes(1);
  });

  it("reads the provider without blocking the worker", async () => {
    const home = mkdtempSync(resolve(tmpdir(), "koed-pds-worker-provider-"));
    const script = resolve(home, "provider.mjs");
    writeFileSync(
      script,
      'setTimeout(() => process.stdout.write("{}"), 300);\n'
    );
    try {
      let timerRan = false;
      setTimeout(() => {
        timerRan = true;
      }, 10);
      await expect(
        resolvePdsProviderRuntimeSecretAsync({
          PATH: process.env.PATH,
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: process.execPath,
          PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON: JSON.stringify([script]),
          PDS_RUNTIME_SECRET_REF: "pds-runtime"
        })
      ).resolves.toBeNull();
      // A synchronous lookup would hold the event loop until the provider exits.
      expect(timerRan).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not start a reloadable runtime without an explicit provider", () => {
    expect(
      createReloadablePdsWorkerRuntimeFromEnvironment({
        repository: {} as MemorySourceRepository,
        envelopeEncryptionProvider: {} as never,
        environment: { KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true" },
        resolveSecret: vi.fn(),
        createRuntime: vi.fn()
      })
    ).toBeNull();
  });

  it("does not start a reloadable runtime while Personal Device Sync is disabled", () => {
    const resolveSecret = vi.fn();
    for (const flag of [undefined, "", "false"]) {
      expect(
        createReloadablePdsWorkerRuntimeFromEnvironment({
          repository: {} as MemorySourceRepository,
          envelopeEncryptionProvider: {} as never,
          environment: {
            KOED_PERSONAL_DEVICE_SYNC_ENABLED: flag,
            PDS_SECRET_PROVIDER: "headless"
          },
          resolveSecret,
          createRuntime: vi.fn()
        })
      ).toBeNull();
    }
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it("rejects an invalid Personal Device Sync flag", () => {
    expect(() =>
      createReloadablePdsWorkerRuntimeFromEnvironment({
        repository: {} as MemorySourceRepository,
        envelopeEncryptionProvider: {} as never,
        environment: {
          KOED_PERSONAL_DEVICE_SYNC_ENABLED: "yes",
          PDS_SECRET_PROVIDER: "headless"
        },
        resolveSecret: vi.fn(),
        createRuntime: vi.fn()
      })
    ).toThrow(
      'KOED_PERSONAL_DEVICE_SYNC_ENABLED must be exactly "true" or "false"'
    );
  });

  it("does not launch the application provider while Personal Device Sync is disabled", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "koed-pds-provider-"));
    const marker = resolve(directory, "launched");
    try {
      expect(
        resolvePdsProviderRuntimeSecret({
          PDS_SECRET_PROVIDER: "headless",
          PDS_SECRET_PROVIDER_COMMAND: process.execPath,
          PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON: JSON.stringify([
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`
          ]),
          PDS_RUNTIME_SECRET_REF: "pds-runtime"
        })
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts the bounded application provider contract", () => {
    const secret = {
      version: 1,
      userId: "user",
      relayUrl: "https://relay.example",
      groupId: "group",
      device: {
        id: "device",
        originDeploymentId: "deployment",
        signingKeyId: "signing",
        signingPrivateSeed: "signing-seed",
        kemKeyId: "kem",
        kemPrivateSeed: "kem-seed"
      },
      authority: { keyId: "authority", publicKey: "public", head: "head" },
      recovery: {
        signingKeyId: "recovery-signing",
        signingPublicKey: "recovery-public"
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
    };
    const resolved = resolvePdsProviderRuntimeSecret({
      KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
      PDS_SECRET_PROVIDER: "headless",
      PDS_SECRET_PROVIDER_COMMAND: process.execPath,
      PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON: JSON.stringify([
        "-e",
        `process.stdout.write(${JSON.stringify(JSON.stringify(secret))})`
      ]),
      PDS_RUNTIME_SECRET_REF: "pds-runtime"
    });
    expect(resolved).toEqual(secret);
  });

  it("rejects an application provider runtime without the opaque provider command", () => {
    expect(
      resolvePdsProviderRuntimeSecret({
        KOED_PERSONAL_DEVICE_SYNC_ENABLED: "true",
        PDS_SECRET_PROVIDER: "headless",
        PDS_RUNTIME_SECRET_REF: "pds-runtime"
      })
    ).toBeNull();
  });

  it("preserves signed native fork lineage on the canonical session", async () => {
    const createCapturedSession = vi.fn().mockResolvedValue({ id: "session" });
    const createConversationItems = vi.fn().mockResolvedValue([{ id: "item" }]);
    const getPdsClosedReplicaSource = vi.fn().mockResolvedValue(null);
    const repository = {
      getPdsClosedReplicaSource,
      createCapturedSession,
      createConversationItems
    } as unknown as MemorySourceRepository;
    const payload = canonicalizePdsJson({
      actor: "assistant",
      type: "message",
      content: "forked session content",
      metadata: {},
      observedAt: "2026-07-15T00:00:01.000Z",
      sequence: "0",
      sourceNativeItemId: "item-0",
      sourceTimestamp: "2026-07-15T00:00:00.000Z"
    });
    const manifest = {
      version: "3",
      profileTransition: null,
      repositoryAssignment: {
        version: "1",
        state: "historical_unresolved",
        assignmentVersion: "1",
        capturedCwd: null,
        branchObservation: null,
        automatic: null,
        override: null,
        selectedAnchor: null
      },
      originDeploymentId: "deployment-origin",
      originDeviceId: "device-origin",
      sourceSequence: "3",
      sourceFingerprint: "source-fingerprint",
      sourceClosureHash: "source-closure-hash",
      closedSession: {
        logicalSessionId: "logical-child",
        externalSessionId: "provider-child",
        forkedFromExternalThreadId: "provider-parent",
        sourceAdapter: "codex",
        sourceAdapterVersion: "codex-transcript-v1",
        sourceClosedAt: "2026-07-15T00:00:02.000Z"
      },
      rawClosure: {
        records: [
          {
            ordinal: "0",
            sourceNativeItemId: "item-0",
            sourceTimestamp: "2026-07-15T00:00:00.000Z",
            observedAt: "2026-07-15T00:00:01.000Z",
            payload: Buffer.from(payload, "utf8").toString("base64url"),
            payloadHash: "payload-hash"
          }
        ]
      }
    } as unknown as PdsSessionManifest;

    await materializePdsSession(
      repository,
      "user",
      "personal-device-group",
      manifest,
      {
        state: "historical_unresolved",
        version: 1,
        automatic: null,
        override: null,
        effective: null
      }
    );

    expect(createCapturedSession).toHaveBeenCalledWith(
      { userId: "user" },
      expect.objectContaining({
        logicalSessionId: "logical-child",
        externalSessionId: "provider-child",
        forkedFromExternalThreadId: "provider-parent"
      })
    );
    expect(createConversationItems).toHaveBeenCalledWith(
      { userId: "user" },
      {
        items: expect.arrayContaining([
          expect.objectContaining({
            sourceKind: "codex",
            sourceAdapterVersion: "codex-transcript-v1",
            sourceEventType: "message",
            rawJson: {
              type: "message",
              role: "assistant",
              content: "forked session content"
            }
          }),
          expect.objectContaining({
            sourceEventType: "pds_session_closed",
            sourceTransport: "pds_relay"
          })
        ])
      }
    );
    getPdsClosedReplicaSource.mockResolvedValue({
      id: "session",
      itemIds: ["item"]
    });
    await expect(
      materializePdsSession(
        repository,
        "user",
        "personal-device-group",
        manifest,
        {
          state: "historical_unresolved",
          version: 1,
          automatic: null,
          override: null,
          effective: null
        }
      )
    ).resolves.toEqual({ id: "session", itemIds: ["item"] });
    expect(createCapturedSession).toHaveBeenCalledTimes(1);
    expect(createConversationItems).toHaveBeenCalledTimes(1);
    expect(getPdsClosedReplicaSource).toHaveBeenLastCalledWith({
      originDeploymentId: "deployment-origin",
      originDeviceId: "device-origin",
      logicalSessionId: manifest.closedSession.logicalSessionId,
      externalSessionId: manifest.closedSession.externalSessionId,
      userId: "user",
      groupId: "personal-device-group",
      sourceFingerprint: manifest.sourceFingerprint,
      closureHash: manifest.sourceClosureHash
    });
  });
});

describe("PDS checkpoint source materialization", () => {
  it("preserves Pi and signed title with stable source item identity across later checkpoints", () => {
    const assignment = {
      state: "historical_unresolved" as const,
      version: 1,
      automatic: null,
      override: null,
      effective: null
    };
    const manifest = {
      repositoryAssignment: {
        version: "1",
        state: "historical_unresolved",
        assignmentVersion: "1",
        capturedCwd: null,
        branchObservation: null,
        automatic: null,
        override: null,
        selectedAnchor: null
      },
      sourceFingerprint: "fingerprint",
      originDeviceId: "studio",
      originDeploymentId: "origin",
      sourceSession: {
        logicalSessionId: "logical",
        externalSessionId: "pi-native",
        sourceRuntime: "pi",
        sourceAdapter: "pi",
        sourceAdapterVersion: "pi-session-v1",
        sourceTitle: "How is it going"
      },
      rawClosure: {
        records: [
          {
            ordinal: "0",
            sourceNativeItemId: "native-item",
            sourceTimestamp: "2026-09-15T00:00:00.000Z",
            observedAt: "2026-09-15T00:00:01.000Z",
            payloadHash: "hash",
            payload: Buffer.from(
              canonicalizePdsJson({
                actor: "user",
                type: "user_message",
                content: "hello",
                metadata: {}
              })
            ).toString("base64url")
          }
        ]
      }
    };
    const first = pdsCheckpointMaterializationSource(
      "group",
      manifest as never,
      assignment
    );
    const later = pdsCheckpointMaterializationSource(
      "group",
      {
        ...manifest,
        sourceSequence: "9"
      } as never,
      assignment
    );
    expect(first.sourceSession).toMatchObject({
      sourceRuntime: "pi",
      sourceKind: "pi",
      sourceTitle: "How is it going"
    });
    expect(first.sourceItems).toEqual(later.sourceItems);
    expect(first.sourceItems[0]).toMatchObject({
      externalItemId: "native-item",
      sourceHash: "hash",
      rawText: "hello"
    });
    expect(
      first.sourceItems.some(
        (item) => item.sourceEventType === "pds_session_closed"
      )
    ).toBe(false);
  });
});
