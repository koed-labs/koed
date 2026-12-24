import { createPdsConfigurationRuntime } from "./personal-device-sync-configuration.js";
import {
  PERSONAL_CONFIGURATION_PROTOCOL,
  personalConfigurationRecordSchema,
  verifyPersonalConfigurationRecord,
  personalConfigurationRecordHash,
  personalConfigurationPackageId
} from "@koed-labs/shared";
import {
  pdsRepositoryKeyHistorySchema,
  resolvePersonalDeviceSyncEnabled
} from "@koed-labs/shared";
import {
  verifyPdsRepositoryAssignmentWithKeyHistory,
  PdsConfigurationCompatibilityError,
  type RepositoryAssignment
} from "@koed-labs/shared";
import {
  createHash,
  randomBytes,
  randomUUID,
  type KeyObject
} from "node:crypto";
import {
  PDS_PROJECT_SELECTION_PROTOCOL,
  pdsProjectSelectionPackageId,
  pdsProjectSelectionRecordSchema,
  verifyPdsProjectSelection
} from "@koed-labs/shared";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type {
  LocalEmbeddingStatus,
  MemorySourceRepository,
  PdsCheckpointConversationItem,
  PdsCheckpointSessionInput
} from "@koed-labs/db";
import {
  PDS_ARTIFACT_PROTOCOL,
  PDS_PEER_RECEIPT_WAIT_MS,
  PDS_PEER_ENDPOINT_RUNTIME_FILE,
  PDS_PROTOCOL,
  PdsRelayClient,
  canonicalizePdsJson,
  createPdsArtifactRecord,
  createPdsEncryptedPayloadPackage,
  createPdsSessionCheckpointPackage,
  createPdsSessionPackageRuntimeContext,
  decryptPdsEncryptedPayloadPackage,
  decryptEnvelopeToUtf8,
  parseCanonicalPdsJson,
  parsePdsArtifactRecordJson,
  parsePdsSessionPackageJson,
  pdsEd25519PrivateKey,
  pdsArtifactCompatibilityHash,
  pdsEmbeddingPair,
  pdsEmbeddingWorkRule,
  pdsPortableMemoryEmbeddingWorkIdentity,
  pdsFinalizedStatementHash,
  pdsFinalizedTwoStageRecordHash,
  pdsSessionPackageDigest,
  signPdsRecord,
  embeddingArtifactOverride,
  resolveSupportedEmbeddingModelConfig,
  normalizePdsPeerEndpoint,
  normalizePdsRelayBaseUrl,
  selectCompletePdsPeerRouteSet,
  validatePdsConflictResolution,
  validatePdsGroupStatement,
  validatePdsTombstone,
  verifyPdsPeerReceipt,
  verifyPdsArtifactRecord,
  verifyAndDecryptPdsSessionSourcePackage,
  isPdsSessionCheckpointManifest,
  validatePdsSessionCheckpointManifest,
  type EnvelopeEncryptionProvider,
  type PdsEmbeddingContractV1,
  type PdsSessionCheckpointManifest,
  type PdsSessionPackage,
  type PdsSessionPackageRuntimeContext,
  type PdsSessionManifest,
  type SupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import type { PdsWorkerSecureRuntime } from "./personal-device-sync-service.js";

/** Must remain byte-for-byte schema-compatible with API secure runtime. */
type RuntimeSecret = {
  version: 1;
  userId: string;
  relayUrl: string;
  groupId: string;
  device: {
    id: string;
    originDeploymentId: string;
    signingKeyId: string;
    signingPrivateSeed: string;
    kemKeyId: string;
    kemPrivateSeed: string;
  };
  authority: { keyId: string; publicKey: string; head: string };
  recovery: { signingKeyId: string; signingPublicKey: string };
  certificate: string;
  recipientCertificates: string[];
  historicalOriginCertificates?: string[];
  historicalProjectKeys?: Record<string, string>;
  groupSecrets: {
    currentEpoch: string;
    contentKey: string;
    sourceFingerprintKey: string;
    tombstoneFloorKey: string;
    projectAliasKey: string;
  };
};

const maximumSecretBytes = 2_000_000;
const maximumPeerEndpointRecordBytes = 4_096;

export const resolvePdsPeerEndpoint = (
  environment: NodeJS.ProcessEnv
): string | null => {
  const configured = environment.KOED_PDS_PEER_URL?.trim();
  if (configured) {
    try {
      return normalizePdsPeerEndpoint(configured);
    } catch {
      return null;
    }
  }
  const koedHome = resolve(
    environment.KOED_HOME?.trim() ||
      `${environment.HOME?.trim() || homedir()}/.koed`
  );
  try {
    const raw = readFileSync(
      resolve(koedHome, "run", PDS_PEER_ENDPOINT_RUNTIME_FILE),
      "utf8"
    );
    if (Buffer.byteLength(raw, "utf8") > maximumPeerEndpointRecordBytes) {
      return null;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      Object.keys(parsed).length !== 2 ||
      parsed.version !== 1 ||
      typeof parsed.endpointUrl !== "string"
    ) {
      return null;
    }
    return normalizePdsPeerEndpoint(parsed.endpointUrl);
  } catch {
    return null;
  }
};

const providerEnvironment = (
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv => ({
  PATH: environment.PATH,
  HOME: environment.HOME,
  USER: environment.USER,
  LANG: environment.LANG,
  LC_ALL: environment.LC_ALL,
  KOED_HOME: environment.KOED_HOME,
  ELECTRON_RUN_AS_NODE: environment.ELECTRON_RUN_AS_NODE
});

const providerArgs = (environment: NodeJS.ProcessEnv): string[] => {
  const raw = environment.PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      parsed.length > 8 ||
      parsed.some((value) => typeof value !== "string" || value.length > 4096)
    ) {
      return [];
    }
    return parsed as string[];
  } catch {
    return [];
  }
};

type ProviderCommand = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
};

const providerRuntimeSecretCommand = (
  environment: NodeJS.ProcessEnv
): ProviderCommand | null => {
  // Each read launches the provider process, so never poll it unless
  // Personal Device Sync is enabled.
  if (!resolvePersonalDeviceSyncEnabled(environment)) return null;
  const provider = environment.PDS_SECRET_PROVIDER?.trim();
  if (provider !== "headless") return null;
  const reference = environment.PDS_RUNTIME_SECRET_REF?.trim();
  const command = environment.PDS_SECRET_PROVIDER_COMMAND?.trim();
  if (
    !reference ||
    !command ||
    !/^[^\s\r\n\0]+$/.test(command) ||
    /[\r\n\0]/.test(reference) ||
    reference.length > 240
  )
    return null;
  return {
    command,
    args: [...providerArgs(environment), "get", reference],
    env: providerEnvironment(environment)
  };
};

const parseProviderRuntimeSecret = (stdout: string): RuntimeSecret | null => {
  if (Buffer.byteLength(stdout, "utf8") > maximumSecretBytes) return null;
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    if (
      typeof value.userId !== "string" ||
      typeof value.groupId !== "string" ||
      typeof value.relayUrl !== "string" ||
      value.version !== 1 ||
      !value.device ||
      !value.authority ||
      !value.groupSecrets ||
      (value.historicalProjectKeys !== undefined &&
        !pdsRepositoryKeyHistorySchema.safeParse(value.historicalProjectKeys)
          .success) ||
      !Array.isArray(value.recipientCertificates) ||
      !(value.recipientCertificates as unknown[]).every(
        (entry) => typeof entry === "string"
      ) ||
      ![
        "id",
        "originDeploymentId",
        "signingKeyId",
        "signingPrivateSeed",
        "kemKeyId",
        "kemPrivateSeed"
      ].every(
        (key) =>
          typeof (value.device as Record<string, unknown>)[key] === "string"
      ) ||
      !["keyId", "publicKey", "head"].every(
        (key) =>
          typeof (value.authority as Record<string, unknown>)[key] === "string"
      ) ||
      !value.recovery ||
      !["signingKeyId", "signingPublicKey"].every(
        (key) =>
          typeof (value.recovery as Record<string, unknown>)[key] === "string"
      ) ||
      ![
        "currentEpoch",
        "contentKey",
        "sourceFingerprintKey",
        "tombstoneFloorKey",
        "projectAliasKey"
      ].every(
        (key) =>
          typeof (value.groupSecrets as Record<string, unknown>)[key] ===
          "string"
      ) ||
      typeof value.certificate !== "string"
    )
      return null;
    return value as unknown as RuntimeSecret;
  } catch {
    return null;
  }
};

export const resolvePdsProviderRuntimeSecret = (
  environment: NodeJS.ProcessEnv
): RuntimeSecret | null => {
  const lookup = providerRuntimeSecretCommand(environment);
  if (!lookup) return null;
  try {
    const result = spawnSync(lookup.command, lookup.args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: lookup.env,
      maxBuffer: maximumSecretBytes + 1,
      timeout: 10_000
    });
    if (
      result.status !== 0 ||
      result.error ||
      typeof result.stdout !== "string"
    )
      return null;
    return parseProviderRuntimeSecret(result.stdout);
  } catch {
    return null;
  }
};

/**
 * Reads the runtime secret without blocking the worker. The provider is a
 * separate process that takes about a second to start.
 */
export const resolvePdsProviderRuntimeSecretAsync = (
  environment: NodeJS.ProcessEnv
): Promise<RuntimeSecret | null> => {
  const lookup = providerRuntimeSecretCommand(environment);
  if (!lookup) return Promise.resolve(null);
  return new Promise<RuntimeSecret | null>((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(lookup.command, lookup.args, {
        env: lookup.env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true
      });
    } catch {
      resolvePromise(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (stdout: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      resolvePromise(
        stdout === null ? null : parseProviderRuntimeSecret(stdout)
      );
    };
    const timeout = setTimeout(() => finish(null), 10_000);
    timeout.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maximumSecretBytes) return finish(null);
      chunks.push(chunk);
    });
    child.once("error", () => finish(null));
    child.once("close", (code) =>
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : null)
    );
  });
};

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`PDS ${label} is invalid`);
  }
  return value as Record<string, unknown>;
};

const PDS_CHECKPOINT_SOURCE_ENVELOPE_KIND = "pds_checkpoint_source_v1";

/** Rewraps retained checkpoint plaintext with the current recipient epoch. */
export const rewrapPdsCheckpointSourceEnvelope = (input: {
  plaintext: string;
  runtime: PdsSessionPackageRuntimeContext;
  servingSigningPrivateKey: KeyObject;
  expiresAt: string;
  expectedGroupId: string;
  expectedPackageId: string;
  expectedSourceManifestHash: string;
}): PdsSessionPackage | null => {
  const envelope = record(
    parseCanonicalPdsJson(input.plaintext),
    "checkpoint source envelope"
  );
  if (!Object.hasOwn(envelope, "kind")) return null;
  const fields = Object.keys(envelope).sort();
  if (
    envelope.kind !== PDS_CHECKPOINT_SOURCE_ENVELOPE_KIND ||
    fields.join("\0") !== ["kind", "manifest", "package"].join("\0")
  ) {
    throw new TypeError("PdsCryptoIdentityError");
  }

  const manifest = validatePdsSessionCheckpointManifest(envelope.manifest);
  const retainedPackage = parsePdsSessionPackageJson(
    canonicalizePdsJson(envelope.package)
  );
  if (
    manifest.packageId !== input.expectedPackageId ||
    retainedPackage.header.groupId !== input.expectedGroupId ||
    retainedPackage.header.packageId !== input.expectedPackageId ||
    retainedPackage.header.sourceManifestHash !==
      input.expectedSourceManifestHash ||
    retainedPackage.header.originDeviceId !== manifest.originDeviceId ||
    retainedPackage.header.contentEpoch !== manifest.contentEpoch
  ) {
    throw new TypeError("PdsCryptoIdentityError");
  }

  // createPdsSessionCheckpointPackage validates the origin signature against
  // the manifest's historical membership certificate, then signs a fresh
  // transport for the current runtime membership and recipient epoch.
  const rewrapped = createPdsSessionCheckpointPackage({
    runtime: input.runtime,
    expiresAt: input.expiresAt,
    servingSigningPrivateKey: input.servingSigningPrivateKey,
    manifest
  });
  if (
    rewrapped.header.groupId !== input.expectedGroupId ||
    rewrapped.header.packageId !== input.expectedPackageId ||
    rewrapped.header.sourceManifestHash !== input.expectedSourceManifestHash ||
    rewrapped.header.originDeviceId !== manifest.originDeviceId ||
    rewrapped.header.contentEpoch !== manifest.contentEpoch
  ) {
    throw new TypeError("PdsCryptoIdentityError");
  }
  return rewrapped;
};

export const resolvePdsLifecycleAuthorizationPublicKey = (
  secret: RuntimeSecret,
  signerKeyId: unknown
): string => {
  if (typeof signerKeyId !== "string") {
    throw new TypeError("PdsCryptoAuthorityError");
  }
  if (signerKeyId === secret.recovery.signingKeyId) {
    return secret.recovery.signingPublicKey;
  }
  const certificate = secret.recipientCertificates
    .map((value) => record(parseCanonicalPdsJson(value), "certificate"))
    .find(
      (value) =>
        value.deviceSigningKeyId === signerKeyId &&
        typeof value.deviceSigningPublicKey === "string"
    );
  if (!certificate) throw new TypeError("PdsCryptoAuthorityError");
  return certificate.deviceSigningPublicKey as string;
};

export const validatePdsLifecycleStatementBinding = (
  kind: "tombstone" | "resolve-conflict",
  lifecycleRecord: Record<string, unknown>,
  statement: Record<string, unknown>
): void => {
  const lifecycleDraft = record(
    lifecycleRecord.draft,
    "lifecycle record draft"
  );
  const statementDraft = record(statement.draft, "lifecycle statement draft");
  const statementBody = record(statementDraft.body, "lifecycle statement body");
  if (
    lifecycleDraft.statementHash !== statementDraft.previousHash ||
    statementDraft.kind !== kind
  ) {
    throw new TypeError("PdsCryptoAuthorityError");
  }
  const lifecycleHash = pdsFinalizedTwoStageRecordHash(
    lifecycleRecord as never
  );
  if (kind === "tombstone") {
    if (
      statementBody.tombstoneHash !== lifecycleHash ||
      statementBody.deletionFloorToken !== lifecycleDraft.deletionFloorToken
    ) {
      throw new TypeError("PdsCryptoAuthorityError");
    }
    return;
  }
  if (
    statementBody.resolutionHash !== lifecycleHash ||
    statementBody.sourceFingerprint !== lifecycleDraft.sourceFingerprint ||
    statementBody.selectedClosureHash !== lifecycleDraft.selectedClosureHash ||
    statementBody.resolution !== lifecycleDraft.resolution
  ) {
    throw new TypeError("PdsCryptoAuthorityError");
  }
};

type PdsRuntimeFactoryInput = {
  repository: MemorySourceRepository;
  envelopeEncryptionProvider: EnvelopeEncryptionProvider;
  environment?: NodeJS.ProcessEnv;
};

const pdsEmbeddingContract = (input: {
  model: SupportedEmbeddingModelConfig;
  modelArtifactHash: string;
}): PdsEmbeddingContractV1 => ({
  artifactClass: "memory_embedding/v1",
  modelKey: input.model.key,
  modelArtifactHash: input.modelArtifactHash,
  dimensions: String(input.model.dimensions),
  tokenizer: input.model.tokenizer,
  inputTransform: input.model.inputTransform,
  pooling: input.model.pooling,
  normalization: input.model.normalization,
  embeddingVersion: input.model.key
});

export const resolvePdsEmbeddingCapability = (input: {
  model: SupportedEmbeddingModelConfig;
  modelArtifactHash: string;
  status: LocalEmbeddingStatus;
}): {
  contract: PdsEmbeddingContractV1;
  compatibilityContractHash: string;
  readiness: "ready" | "unavailable";
} => {
  const contract = pdsEmbeddingContract(input);
  return {
    contract,
    compatibilityContractHash: pdsArtifactCompatibilityHash(contract),
    readiness:
      input.status.healthy &&
      input.status.model === input.model.key &&
      input.status.dimensions === input.model.dimensions
        ? "ready"
        : "unavailable"
  };
};

type PdsDirectPeerClient = Pick<
  PdsRelayClient,
  "upload" | "waitForWake" | "peerReceipt"
>;

/** An older package ACK must not roll back a relay's already advanced cursor. */
export const advancePdsReceivedSourceCursor = async (
  client: Pick<PdsRelayClient, "cursors" | "advanceCursor">,
  originDeviceId: string,
  sequence: string
): Promise<void> => {
  const response = record(await client.cursors(), "cursors");
  if (!Array.isArray(response.cursors) || !/^(0|[1-9][0-9]*)$/.test(sequence))
    throw new TypeError("PdsCryptoCursorError");
  let current: string | undefined;
  for (const value of response.cursors) {
    const cursor = record(value, "cursor");
    if (
      typeof cursor.originDeviceId !== "string" ||
      typeof cursor.sequence !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(cursor.sequence)
    )
      throw new TypeError("PdsCryptoCursorError");
    if (cursor.originDeviceId !== originDeviceId) continue;
    if (current !== undefined) throw new TypeError("PdsCryptoCursorError");
    current = cursor.sequence;
  }
  if (current === undefined || BigInt(current) < BigInt(sequence))
    await client.advanceCursor(originDeviceId, sequence);
};

export const deliverPdsPackageDirect = async (input: {
  pkg: PdsSessionPackage;
  clients: ReadonlyMap<string, PdsDirectPeerClient> | null;
  verifyReceipt: (input: {
    recipientDeviceId: string;
    canonicalAck: string;
  }) => void;
  receiptSignal?: () => AbortSignal;
}): Promise<boolean> => {
  if (!input.clients?.size) return false;
  try {
    await Promise.all(
      [...input.clients.entries()].map(async ([recipientDeviceId, client]) => {
        const committed = await client.upload(input.pkg);
        if (committed.transportId !== input.pkg.header.transportId) {
          throw new Error("PdsPeerTransportIdentityError");
        }
        if (committed.deliveryState !== "acked") {
          await client.waitForWake(
            input.receiptSignal?.() ??
              AbortSignal.timeout(PDS_PEER_RECEIPT_WAIT_MS),
            [input.pkg.header.transportId]
          );
        }
        const canonicalAck = await client.peerReceipt(
          input.pkg.header.transportId,
          recipientDeviceId
        );
        if (!canonicalAck) {
          throw new Error("PdsPeerReceiptUnavailableError");
        }
        input.verifyReceipt({ recipientDeviceId, canonicalAck });
      })
    );
    return true;
  } catch {
    return false;
  }
};

const createPdsWorkerRuntimeFromSecret = (
  input: PdsRuntimeFactoryInput,
  secret: RuntimeSecret
): PdsWorkerSecureRuntime | null => {
  try {
    const runtime = createPdsSessionPackageRuntimeContext({
      authorityPublicKey: secret.authority.publicKey,
      authorityKeyId: secret.authority.keyId,
      groupId: secret.groupId,
      authorityHead: secret.authority.head,
      currentEpoch: secret.groupSecrets.currentEpoch,
      servingCertificate: secret.certificate,
      recipientCertificate: secret.certificate,
      recipientCertificates: secret.recipientCertificates,
      historicalOriginCertificates: secret.historicalOriginCertificates
    });
    const signingKey = pdsEd25519PrivateKey(
      secret.device.signingPrivateSeed,
      runtime.recipient.signingPublicKey
    );
    const runtimeForServing = (servingDeviceId: string) => {
      const servingCertificate = secret.recipientCertificates.find(
        (certificate) => {
          try {
            return (
              record(parseCanonicalPdsJson(certificate), "certificate")
                .deviceId === servingDeviceId
            );
          } catch {
            return false;
          }
        }
      );
      if (!servingCertificate) throw new Error("PdsCryptoAuthorityError");
      return createPdsSessionPackageRuntimeContext({
        authorityPublicKey: secret.authority.publicKey,
        authorityKeyId: secret.authority.keyId,
        groupId: secret.groupId,
        authorityHead: secret.authority.head,
        currentEpoch: secret.groupSecrets.currentEpoch,
        servingCertificate,
        recipientCertificate: secret.certificate,
        recipientCertificates: secret.recipientCertificates,
        historicalOriginCertificates: secret.historicalOriginCertificates
      });
    };
    const relayIdentity = (certificate: string) => ({
      certificate,
      deviceId: runtime.recipient.deviceId,
      signingKeyId: runtime.recipient.signingKeyId,
      signingPublicKey: runtime.recipient.signingPublicKey,
      signingPrivateSeed: secret.device.signingPrivateSeed
    });
    let relay = new PdsRelayClient({
      baseUrl: secret.relayUrl,
      identity: relayIdentity(secret.certificate)
    });
    const environment = input.environment ?? process.env;
    const localRelayUrl = environment.MEMORY_API_URL?.trim() || null;
    const localRelay =
      localRelayUrl &&
      normalizePdsRelayBaseUrl(localRelayUrl) !==
        normalizePdsRelayBaseUrl(secret.relayUrl)
        ? new PdsRelayClient({
            baseUrl: localRelayUrl,
            identity: relayIdentity(secret.certificate)
          })
        : null;
    const configuration = input.repository.personalConfiguration
      ? createPdsConfigurationRuntime({
          repository: input.repository.personalConfiguration,
          runtime,
          signingKey,
          relay: () => relay,
          encryption: input.envelopeEncryptionProvider,
          userId: secret.userId,
          groupId: secret.groupId,
          originDeploymentId: secret.device.originDeploymentId,
          activeCertificates: secret.recipientCertificates
        })
      : null;
    let peerRoutes = new Map<string, string>();
    const peerCertificate = new Map(
      secret.recipientCertificates.map((certificate) => [
        String(
          record(parseCanonicalPdsJson(certificate), "certificate").deviceId
        ),
        certificate
      ])
    );
    const inboundRoutes = new Map<string, PdsRelayClient>();
    const downloaded = new Map<
      string,
      {
        pkg: PdsSessionPackage;
        transport: Record<string, unknown>;
        client: PdsRelayClient;
      }
    >();
    const pendingOutboundTransports = new Set<string>();
    const selectionWorkerId = randomUUID();
    const peerClientsFor = (
      pkg: PdsSessionPackage
    ): Map<string, PdsRelayClient> | null => {
      const intended = pkg.header.intendedRecipientSnapshot.filter(
        (deviceId) => deviceId !== runtime.recipient.deviceId
      );
      const selected = new Map<string, PdsRelayClient>();
      for (const deviceId of intended) {
        const endpoint = peerRoutes.get(deviceId);
        if (!endpoint) return null;
        selected.set(
          deviceId,
          new PdsRelayClient({
            baseUrl: endpoint,
            identity: relayIdentity(secret.certificate)
          })
        );
      }
      return selected.size > 0 ? selected : null;
    };
    const deliverDirect = async (pkg: PdsSessionPackage): Promise<boolean> => {
      const clients = peerClientsFor(pkg);
      return await deliverPdsPackageDirect({
        pkg,
        clients,
        verifyReceipt: ({ recipientDeviceId, canonicalAck }) => {
          const certificate = peerCertificate.get(recipientDeviceId);
          if (!certificate) throw new Error("PdsPeerReceiptUnavailableError");
          verifyPdsPeerReceipt({
            canonicalAck,
            certificate,
            authorityPublicKey: secret.authority.publicKey,
            authorityKeyId: secret.authority.keyId,
            authorityHead: secret.authority.head,
            currentEpoch: secret.groupSecrets.currentEpoch,
            groupId: secret.groupId,
            transportId: pkg.header.transportId,
            packageId: pkg.header.packageId,
            sourceManifestHash: pkg.header.sourceManifestHash,
            intendedRecipientSnapshotHash:
              pkg.header.intendedRecipientSnapshotHash,
            recipientDeviceId
          });
        }
      });
    };
    return {
      heartbeatGroups() {
        return Promise.resolve([secret.groupId]);
      },
      async refreshPeerRoutes() {
        await configuration?.refreshCapabilities();
        const peerEndpoint = resolvePdsPeerEndpoint(environment);
        if (!peerEndpoint || !localRelay) {
          peerRoutes = new Map();
          return;
        }
        await relay.advertisePeerRoute(peerEndpoint);
        const records = await relay.peerRoutes();
        peerRoutes =
          selectCompletePdsPeerRouteSet({
            records,
            intendedRecipientDeviceIds: records.map(
              (peerRoute) => peerRoute.deviceId
            ),
            groupId: secret.groupId,
            authorityHead: secret.authority.head,
            currentEpoch: secret.groupSecrets.currentEpoch,
            authorityPublicKey: secret.authority.publicKey,
            authorityKeyId: secret.authority.keyId,
            activeCertificates: secret.recipientCertificates
          }) ?? new Map<string, string>();
      },
      async reconcilePersonalConfiguration() {
        return (await configuration?.reconcile()) ?? 0;
      },
      async reconcileProjectSelections() {
        const journal = input.repository.personalProjectSelections;
        if (!journal) return 0;
        await journal.refreshRecipients({
          userId: secret.userId,
          groupId: secret.groupId,
          epoch: runtime.epoch,
          authorDeviceId: runtime.recipient.deviceId
        });
        const claimed = await journal.claimDelivery({
          userId: secret.userId,
          groupId: secret.groupId,
          workerId: selectionWorkerId
        });
        for (const entry of claimed) {
          const lease = { workerId: selectionWorkerId, outboxId: entry.id };
          try {
            if (
              !(await journal.beginDelivery({
                ...lease,
                userId: secret.userId,
                groupId: secret.groupId,
                expectedEpoch: runtime.epoch
              }))
            ) {
              await journal.settleDelivery({
                ...lease,
                state: entry.state,
                transportId: entry.transportId ?? undefined,
                retryAt: new Date(Date.now() + 30_000)
              });
              continue;
            }
            if (entry.state === "committed" && entry.transportId) {
              try {
                const response = record(
                  await relay.transport(entry.transportId),
                  "selection receipt"
                );
                const receipt = record(
                  response.transport,
                  "selection transport"
                );
                if (
                  receipt.transportId !== entry.transportId ||
                  !["pending", "acked"].includes(String(receipt.deliveryState))
                )
                  throw new TypeError("PdsCryptoIdentityError");
                await journal.settleDelivery({
                  ...lease,
                  state:
                    receipt.deliveryState === "acked" ? "acked" : "committed",
                  transportId: entry.transportId,
                  retryAt: new Date(Date.now() + 30_000)
                });
                continue;
              } catch (error) {
                if (
                  !(error instanceof Error) ||
                  error.name !== "PdsRelayNotFoundError"
                )
                  throw error;
              }
            }
            const plaintext = canonicalizePdsJson(entry.record);
            const manifestHash = createHash("sha256")
              .update(plaintext)
              .digest("base64url");
            if (
              entry.record.revision.authorDeviceId !==
                runtime.recipient.deviceId ||
              entry.record.revision.authorSigningKeyId !==
                runtime.recipient.signingKeyId
            )
              throw new TypeError("PdsCryptoAuthorityError");
            const transportId = randomBytes(32).toString("base64url");
            const pkg = createPdsEncryptedPayloadPackage({
              runtime,
              expiresAt: new Date(
                Date.now() + 24 * 60 * 60 * 1000
              ).toISOString(),
              servingSigningPrivateKey: signingKey,
              transportId,
              packageId: pdsProjectSelectionPackageId(
                manifestHash,
                transportId
              ),
              manifestHash,
              originDeviceId: runtime.recipient.deviceId,
              contentEpoch: runtime.epoch,
              plaintext
            });
            const direct = await deliverDirect(pkg);
            const committed = direct
              ? {
                  deliveryState: "acked" as const,
                  transportId: pkg.header.transportId
                }
              : await relay.upload(pkg);
            await journal.settleDelivery({
              ...lease,
              state: committed.deliveryState,
              transportId: committed.transportId,
              retryAt: new Date(Date.now() + 30_000)
            });
          } catch {
            await journal.settleDelivery({
              ...lease,
              state: "pending",
              retryAt: new Date(
                Date.now() +
                  Math.min(300_000, 1000 * 2 ** Math.min(entry.attemptCount, 8))
              )
            });
          }
        }
        return claimed.length;
      },
      async reconcileArtifacts() {
        const pendingCompletions =
          await input.repository.listPdsPendingArtifactClaimCompletions({
            userId: secret.userId,
            groupId: secret.groupId,
            producerDeviceId: runtime.recipient.deviceId,
            limit: 100
          });
        for (const pending of pendingCompletions) {
          if (
            !(await relay.completeSemanticWorkClaim({
              workIdentity: pending.workIdentity,
              ...(pending.boundEmbedding
                ? { artifactId: pending.artifactId }
                : {}),
              claimGeneration: pending.claimGeneration
            }))
          ) {
            continue;
          }
          await input.repository.markPdsArtifactClaimCompleted({
            userId: secret.userId,
            groupId: secret.groupId,
            artifactId: pending.artifactId,
            producerDeviceId: runtime.recipient.deviceId,
            claimGeneration: pending.claimGeneration
          });
        }
        const candidates =
          await input.repository.listPdsPortableMemoryEventCandidates({
            userId: secret.userId,
            groupId: secret.groupId,
            limit: 50
          });
        let staged = 0;
        for (const candidate of candidates) {
          const compatibilityContractHash = pdsArtifactCompatibilityHash(
            candidate.compatibilityContract
          );
          const claim = await relay.acquireSemanticWorkClaim({
            workIdentity: candidate.workIdentity,
            workClass: "projection",
            compatibilityContractHash
          });
          if (!claim) continue;
          if (
            claim.claimantDeviceId !== runtime.recipient.deviceId ||
            claim.workIdentity !== candidate.workIdentity ||
            claim.compatibilityContractHash !== compatibilityContractHash ||
            !(await input.repository.recordPdsSemanticWorkClaim({
              userId: secret.userId,
              groupId: secret.groupId,
              claim
            }))
          ) {
            throw new Error("PdsCryptoAuthorityError");
          }
          const record = createPdsArtifactRecord({
            groupId: secret.groupId,
            workIdentity: candidate.workIdentity,
            sourcePackageId: candidate.sourcePackageId,
            sourceManifestHash: candidate.sourceManifestHash,
            sourceFingerprint: candidate.sourceFingerprint,
            sourceClosureHash: candidate.sourceClosureHash,
            producerDeviceId: runtime.recipient.deviceId,
            producerSigningKeyId: runtime.recipient.signingKeyId,
            claimGeneration: claim.claimGeneration,
            compatibilityContract: candidate.compatibilityContract,
            payload: {
              artifactClass: "memory_event/v1",
              items: [candidate.event]
            },
            createdAt: new Date().toISOString(),
            producerSigningPrivateKey: signingKey
          });
          const canonicalRecord = canonicalizePdsJson(record);
          const manifestHash = createHash("sha256")
            .update(canonicalRecord)
            .digest("base64url");
          const transport = createPdsEncryptedPayloadPackage({
            runtime,
            expiresAt: new Date(
              Date.now() + 24 * 60 * 60 * 1_000
            ).toISOString(),
            servingSigningPrivateKey: signingKey,
            packageId: record.manifest.artifactId,
            manifestHash,
            originDeviceId: runtime.recipient.deviceId,
            contentEpoch: runtime.epoch,
            plaintext: canonicalRecord
          });
          const encryptedEnvelope =
            await input.envelopeEncryptionProvider.encrypt({
              plaintext: canonicalizePdsJson(transport),
              scope: {
                tenantId: secret.userId,
                objectClass: "pds_outbound_artifact"
              },
              provenance: {
                rowFamily: "pds_portable_artifacts",
                sourceTable: "pds_portable_artifacts",
                sourceId: record.manifest.artifactId
              },
              ciphertextLocation: "pds_portable_artifacts",
              aad: {
                ownerUserId: secret.userId,
                groupId: secret.groupId,
                artifactId: record.manifest.artifactId
              }
            });
          const result = await input.repository.stagePdsPortableArtifact({
            userId: secret.userId,
            groupId: secret.groupId,
            localSessionId: candidate.localSessionId,
            localMemoryEventId: candidate.localMemoryEventId,
            record,
            transportManifestHash: manifestHash,
            encryptedEnvelope
          });
          if (
            !(await relay.completeSemanticWorkClaim({
              workIdentity: claim.workIdentity,
              claimGeneration: claim.claimGeneration
            })) ||
            !(await input.repository.markPdsArtifactClaimCompleted({
              userId: secret.userId,
              groupId: secret.groupId,
              artifactId: record.manifest.artifactId,
              producerDeviceId: runtime.recipient.deviceId,
              claimGeneration: claim.claimGeneration
            }))
          ) {
            throw new Error("PdsRelayRetryableError");
          }
          if (result.inserted) staged += 1;
        }
        const policy =
          await input.repository.getPersonalSourceReplicationPolicy?.({
            userId: secret.userId
          });
        if (!(policy?.enabled && policy.mode === "hosted_personal")) {
          const environment = input.environment ?? process.env;
          const embeddingModel = resolveSupportedEmbeddingModelConfig(
            environment.EMBEDDING_MODEL
          );
          const modelArtifactHash =
            embeddingArtifactOverride(environment) ??
            embeddingModel.defaultArtifactSha256;
          const embeddingContract = pdsEmbeddingContract({
            model: embeddingModel,
            modelArtifactHash
          });
          const agreedRule = pdsEmbeddingWorkRule();
          const sender = pdsEmbeddingPair("work", "send");
          const agreement =
            agreedRule &&
            sender?.contractHash ===
              pdsArtifactCompatibilityHash(embeddingContract)
              ? (
                  logicalSourceType: "memory_event" | "lcm_node",
                  logicalSourceId: string,
                  sourceContentHash: string,
                  canonicalSourceTextHash: string
                ) => {
                  const identities = agreedRule.contracts.map(
                    (compatibilityContractHash) =>
                      pdsPortableMemoryEmbeddingWorkIdentity({
                        logicalSourceType,
                        logicalSourceId,
                        sourceContentHash,
                        compatibilityContractHash
                      })
                  );
                  return {
                    embeddingAgreement: {
                      rule: agreedRule.revision,
                      token: createHash("sha256")
                        .update(
                          canonicalizePdsJson([
                            "koed/pds-embedding-work/v1",
                            secret.groupId,
                            agreedRule.revision,
                            identities,
                            canonicalSourceTextHash
                          ])
                        )
                        .digest("base64url")
                    }
                  };
                }
              : undefined;
          const embeddingClaimCandidates =
            await input.repository.listPdsMemoryEmbeddingClaimCandidates({
              userId: secret.userId,
              groupId: secret.groupId,
              contract: embeddingContract,
              limit: 100
            });
          if (embeddingClaimCandidates.length > 0) {
            const status = await input.repository.getLocalEmbeddingStatus();
            const capability = resolvePdsEmbeddingCapability({
              model: embeddingModel,
              modelArtifactHash,
              status
            });
            const advertisedAt = new Date();
            const accepted = await relay.advertiseSemanticCapability({
              capability: "memory_embedding",
              compatibilityContractHash: capability.compatibilityContractHash,
              readiness: capability.readiness,
              advertisedAt: advertisedAt.toISOString(),
              expiresAt: new Date(
                advertisedAt.getTime() + 2 * 60_000
              ).toISOString()
            });
            if (!accepted) throw new Error("PdsCryptoAuthorityError");
            if (capability.readiness === "ready") {
              for (const candidate of embeddingClaimCandidates) {
                let binding;
                if (agreement) {
                  const source = await input.repository.getEmbeddableSource(
                    candidate.localSourceType === "lcm_node"
                      ? "memory_node"
                      : "memory_event",
                    candidate.localSourceId
                  );
                  if (!source || source.ownerUserId !== secret.userId) continue;
                  binding = agreement(
                    candidate.localSourceType,
                    candidate.logicalSourceId,
                    candidate.sourceContentHash,
                    createHash("sha256").update(source.text).digest("base64url")
                  );
                }
                const claim = await relay.acquireSemanticWorkClaim({
                  ...binding,
                  workIdentity: candidate.workIdentity,
                  workClass: "memory_embedding",
                  compatibilityContractHash:
                    candidate.compatibilityContractHash,
                  leaseSeconds: 3600
                });
                if (
                  claim &&
                  claim.claimantDeviceId === runtime.recipient.deviceId &&
                  claim.workClass === "memory_embedding" &&
                  claim.workIdentity === candidate.workIdentity &&
                  claim.compatibilityContractHash ===
                    candidate.compatibilityContractHash
                ) {
                  await input.repository.recordPdsSemanticWorkClaim({
                    userId: secret.userId,
                    groupId: secret.groupId,
                    claim,
                    localSource: {
                      sourceType: candidate.localSourceType,
                      sourceId: candidate.localSourceId,
                      contentHash: candidate.sourceContentHash
                    }
                  });
                }
              }
            }
          }
          const embeddingCandidates =
            await input.repository.listPdsPortableMemoryEmbeddingCandidates({
              userId: secret.userId,
              groupId: secret.groupId,
              contract: embeddingContract,
              limit: 100
            });
          for (const candidate of embeddingCandidates) {
            const first = candidate.chunks[0]!.embedding;
            const compatibilityContractHash = pdsArtifactCompatibilityHash(
              candidate.compatibilityContract
            );
            const claim = await relay.acquireSemanticWorkClaim({
              workIdentity: candidate.workIdentity,
              workClass: "memory_embedding",
              ...agreement?.(
                first.logicalSourceType,
                first.logicalSourceId,
                first.sourceContentHash,
                first.canonicalSourceTextHash
              ),
              compatibilityContractHash
            });
            if (!claim) continue;
            if (
              claim.claimantDeviceId !== runtime.recipient.deviceId ||
              claim.workIdentity !== candidate.workIdentity ||
              claim.compatibilityContractHash !== compatibilityContractHash ||
              !(await input.repository.recordPdsSemanticWorkClaim({
                userId: secret.userId,
                groupId: secret.groupId,
                claim
              }))
            ) {
              throw new Error("PdsCryptoAuthorityError");
            }
            const record = createPdsArtifactRecord({
              groupId: secret.groupId,
              workIdentity: candidate.workIdentity,
              sourcePackageId: candidate.sourcePackageId,
              sourceManifestHash: candidate.sourceManifestHash,
              sourceFingerprint: candidate.sourceFingerprint,
              sourceClosureHash: candidate.sourceClosureHash,
              producerDeviceId: runtime.recipient.deviceId,
              producerSigningKeyId: runtime.recipient.signingKeyId,
              claimGeneration: claim.claimGeneration,
              compatibilityContract: candidate.compatibilityContract,
              payload: {
                artifactClass: "memory_embedding/v1",
                items: candidate.chunks.map((chunk) => chunk.embedding)
              },
              createdAt: new Date().toISOString(),
              producerSigningPrivateKey: signingKey
            });
            const canonicalRecord = canonicalizePdsJson(record);
            const manifestHash = createHash("sha256")
              .update(canonicalRecord)
              .digest("base64url");
            const transport = createPdsEncryptedPayloadPackage({
              runtime,
              expiresAt: new Date(
                Date.now() + 24 * 60 * 60 * 1_000
              ).toISOString(),
              servingSigningPrivateKey: signingKey,
              packageId: record.manifest.artifactId,
              manifestHash,
              originDeviceId: runtime.recipient.deviceId,
              contentEpoch: runtime.epoch,
              plaintext: canonicalRecord
            });
            const encryptedEnvelope =
              await input.envelopeEncryptionProvider.encrypt({
                plaintext: canonicalizePdsJson(transport),
                scope: {
                  tenantId: secret.userId,
                  objectClass: "pds_outbound_artifact"
                },
                provenance: {
                  rowFamily: "pds_portable_artifacts",
                  sourceTable: "pds_portable_artifacts",
                  sourceId: record.manifest.artifactId
                },
                ciphertextLocation: "pds_portable_artifacts",
                aad: {
                  ownerUserId: secret.userId,
                  groupId: secret.groupId,
                  artifactId: record.manifest.artifactId
                }
              });
            const result = await input.repository.stagePdsPortableArtifact({
              userId: secret.userId,
              groupId: secret.groupId,
              localSessionId: candidate.localSessionId,
              localMemoryEmbeddingIds: candidate.chunks.map(
                (chunk) => chunk.localMemoryEmbeddingId
              ),
              record,
              transportManifestHash: manifestHash,
              encryptedEnvelope
            });
            if (
              !(await relay.completeSemanticWorkClaim({
                ...(first.processing
                  ? { artifactId: record.manifest.artifactId }
                  : {}),
                workIdentity: claim.workIdentity,
                claimGeneration: claim.claimGeneration
              })) ||
              !(await input.repository.markPdsArtifactClaimCompleted({
                userId: secret.userId,
                groupId: secret.groupId,
                artifactId: record.manifest.artifactId,
                producerDeviceId: runtime.recipient.deviceId,
                claimGeneration: claim.claimGeneration
              }))
            ) {
              throw new Error("PdsRelayRetryableError");
            }
            if (result.inserted) staged += 1;
          }
        }
        const claimedLcmWorkIntents =
          await input.repository.listClaimedPdsLcmWorkIntents({
            userId: secret.userId,
            groupId: secret.groupId,
            deviceId: runtime.recipient.deviceId,
            limit: 50
          });
        for (const intent of claimedLcmWorkIntents) {
          if (
            !intent.claimGeneration ||
            !(await relay.renewSemanticWorkClaim({
              workIdentity: intent.workIdentity,
              claimGeneration: intent.claimGeneration,
              leaseSeconds: 3600
            })) ||
            !(await input.repository.renewPdsSemanticWorkClaim({
              userId: secret.userId,
              groupId: secret.groupId,
              deviceId: runtime.recipient.deviceId,
              workIdentity: intent.workIdentity,
              claimGeneration: intent.claimGeneration,
              leaseSeconds: 3600
            }))
          ) {
            throw new Error("PdsRelayRetryableError");
          }
        }
        const lcmWorkIntents =
          await input.repository.listPendingPdsLcmWorkIntents({
            userId: secret.userId,
            groupId: secret.groupId,
            limit: 50
          });
        for (const intent of lcmWorkIntents) {
          const claim = await relay.acquireSemanticWorkClaim({
            workIdentity: intent.workIdentity,
            workClass: intent.workClass,
            compatibilityContractHash: intent.compatibilityContractHash,
            leaseSeconds: 3600
          });
          if (!claim) continue;
          if (
            claim.claimantDeviceId !== runtime.recipient.deviceId ||
            claim.workIdentity !== intent.workIdentity ||
            claim.compatibilityContractHash !==
              intent.compatibilityContractHash ||
            !(await input.repository.recordPdsSemanticWorkClaim({
              userId: secret.userId,
              groupId: secret.groupId,
              claim
            })) ||
            !(await input.repository.markPdsLcmWorkIntentClaimed({
              userId: secret.userId,
              groupId: secret.groupId,
              deviceId: runtime.recipient.deviceId,
              localMemoryNodeId: intent.localMemoryNodeId,
              workIdentity: intent.workIdentity,
              claimGeneration: claim.claimGeneration
            }))
          ) {
            throw new Error("PdsCryptoAuthorityError");
          }
        }
        const lcmCandidates =
          await input.repository.listPdsPortableLcmNodeCandidates({
            userId: secret.userId,
            groupId: secret.groupId,
            limit: 50
          });
        for (const candidate of lcmCandidates) {
          if (candidate.claimantDeviceId !== runtime.recipient.deviceId) {
            throw new Error("PdsCryptoAuthorityError");
          }
          const record = createPdsArtifactRecord({
            groupId: secret.groupId,
            workIdentity: candidate.workIdentity,
            sourcePackageId: candidate.sourcePackageId,
            sourceManifestHash: candidate.sourceManifestHash,
            sourceFingerprint: candidate.sourceFingerprint,
            sourceClosureHash: candidate.sourceClosureHash,
            producerDeviceId: runtime.recipient.deviceId,
            producerSigningKeyId: runtime.recipient.signingKeyId,
            claimGeneration: candidate.claimGeneration,
            compatibilityContract: candidate.compatibilityContract,
            payload: {
              artifactClass: "lcm_node/v1",
              items: [candidate.node]
            },
            createdAt: new Date().toISOString(),
            producerSigningPrivateKey: signingKey
          });
          const canonicalRecord = canonicalizePdsJson(record);
          const manifestHash = createHash("sha256")
            .update(canonicalRecord)
            .digest("base64url");
          const transport = createPdsEncryptedPayloadPackage({
            runtime,
            expiresAt: new Date(
              Date.now() + 24 * 60 * 60 * 1_000
            ).toISOString(),
            servingSigningPrivateKey: signingKey,
            packageId: record.manifest.artifactId,
            manifestHash,
            originDeviceId: runtime.recipient.deviceId,
            contentEpoch: runtime.epoch,
            plaintext: canonicalRecord
          });
          const encryptedEnvelope =
            await input.envelopeEncryptionProvider.encrypt({
              plaintext: canonicalizePdsJson(transport),
              scope: {
                tenantId: secret.userId,
                objectClass: "pds_outbound_artifact"
              },
              provenance: {
                rowFamily: "pds_portable_artifacts",
                sourceTable: "pds_portable_artifacts",
                sourceId: record.manifest.artifactId
              },
              ciphertextLocation: "pds_portable_artifacts",
              aad: {
                ownerUserId: secret.userId,
                groupId: secret.groupId,
                artifactId: record.manifest.artifactId
              }
            });
          const result = await input.repository.stagePdsPortableArtifact({
            userId: secret.userId,
            groupId: secret.groupId,
            localSessionId: candidate.localSessionId,
            localMemoryNodeId: candidate.localMemoryNodeId,
            record,
            transportManifestHash: manifestHash,
            encryptedEnvelope
          });
          if (
            !(await relay.completeSemanticWorkClaim({
              workIdentity: candidate.workIdentity,
              claimGeneration: candidate.claimGeneration
            })) ||
            !(await input.repository.markPdsArtifactClaimCompleted({
              userId: secret.userId,
              groupId: secret.groupId,
              artifactId: record.manifest.artifactId,
              producerDeviceId: runtime.recipient.deviceId,
              claimGeneration: candidate.claimGeneration
            }))
          ) {
            throw new Error("PdsRelayRetryableError");
          }
          if (result.inserted) staged += 1;
        }
        return staged;
      },
      waitForWake(signal) {
        const waitForRelay = async (relaySignal?: AbortSignal) => {
          await relay.waitForWake(
            relaySignal,
            Array.from(pendingOutboundTransports)
          );
          // The wake may have been caused by one of these ACK cursors. Durable
          // committed-outbox reconciliation adds back any still-pending cursor.
          pendingOutboundTransports.clear();
        };
        if (!localRelay) {
          return waitForRelay(signal);
        }
        const relayAbort = new AbortController();
        const localAbort = new AbortController();
        const abort = () => {
          relayAbort.abort();
          localAbort.abort();
        };
        signal?.addEventListener("abort", abort, { once: true });
        return Promise.race([
          waitForRelay(relayAbort.signal),
          localRelay.waitForWake(localAbort.signal)
        ]).finally(() => {
          abort();
          signal?.removeEventListener("abort", abort);
        });
      },
      async publish(work) {
        const stored = await input.repository.getPdsOutboxEncryptedEnvelope({
          workerId: work.workerId,
          outboxId: work.outboxId
        });
        // Service owns lease identity; normal runtime gets package only through secure repo path.
        if (!stored) throw new Error("PdsRelayRetryableError");
        if (
          stored.groupId !== secret.groupId ||
          stored.userId !== secret.userId
        ) {
          throw new Error("PdsCryptoIdentityError");
        }
        const plaintext = await decryptEnvelopeToUtf8(
          input.envelopeEncryptionProvider,
          stored.encryptedEnvelope as never
        );
        const pkg =
          rewrapPdsCheckpointSourceEnvelope({
            plaintext,
            runtime,
            servingSigningPrivateKey: signingKey,
            expiresAt: new Date(
              Date.now() + 24 * 60 * 60 * 1_000
            ).toISOString(),
            expectedGroupId: secret.groupId,
            expectedPackageId: work.packageId,
            expectedSourceManifestHash: work.sourceManifestHash
          }) ?? parsePdsSessionPackageJson(plaintext);
        if (
          pkg.header.packageId !== work.packageId ||
          pkg.header.sourceManifestHash !== work.sourceManifestHash
        ) {
          throw new Error("PdsCryptoIdentityError");
        }
        if (stored.requiresSourceContext) {
          if (!configuration)
            throw new PdsConfigurationCompatibilityError("source_context_v1", [
              secret.device.id
            ]);
          await configuration.requireSourceContextRecipients();
        }
        if (await deliverDirect(pkg)) {
          return { state: "acked" as const };
        }
        const committed = await relay.upload(pkg);
        if (committed.deliveryState === "acked") {
          pendingOutboundTransports.delete(committed.transportId);
        } else {
          pendingOutboundTransports.add(committed.transportId);
        }
        return {
          state: committed.deliveryState,
          transportId: committed.transportId
        };
      },
      async publishArtifact(work) {
        const stored =
          await input.repository.getPdsArtifactOutboxEncryptedEnvelope({
            workerId: work.workerId,
            outboxId: work.outboxId
          });
        if (!stored) throw new Error("PdsRelayRetryableError");
        const pkg = parsePdsSessionPackageJson(
          await decryptEnvelopeToUtf8(
            input.envelopeEncryptionProvider,
            stored.encryptedEnvelope as never
          )
        );
        if (
          pkg.header.packageId !== work.packageId ||
          pkg.header.groupId !== secret.groupId ||
          pkg.header.servingDeviceId !== runtime.recipient.deviceId ||
          pkg.header.packageId !== work.artifactId ||
          pkg.header.sourceManifestHash !== work.manifestHash
        ) {
          throw new Error("PdsCryptoIdentityError");
        }
        if (await deliverDirect(pkg)) {
          return {
            state: "acked" as const,
            transportId: pkg.header.transportId
          };
        }
        const committed = await relay.upload(pkg);
        if (committed.deliveryState === "acked") {
          pendingOutboundTransports.delete(committed.transportId);
        } else {
          pendingOutboundTransports.add(committed.transportId);
        }
        return {
          state: committed.deliveryState,
          transportId: committed.transportId
        };
      },
      async outboundState(work) {
        if (work.groupId !== secret.groupId)
          throw new Error("PdsCryptoIdentityError");
        let responseValue: unknown;
        try {
          responseValue = await relay.transport(work.transportId, work.signal);
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === "PdsRelayNotFoundError"
          ) {
            pendingOutboundTransports.delete(work.transportId);
            return "missing" as const;
          }
          throw error;
        }
        const response = record(responseValue, "transport response");
        const transport = record(response.transport, "transport");
        if (
          transport.transportId !== work.transportId ||
          (transport.deliveryState !== "pending" &&
            transport.deliveryState !== "acked")
        ) {
          throw new TypeError("PdsRelayTransportError");
        }
        if (transport.deliveryState === "acked") {
          pendingOutboundTransports.delete(work.transportId);
          return "acked";
        }
        pendingOutboundTransports.add(work.transportId);
        return "committed";
      },
      async pollLifecycle() {
        // Control endpoint permits prior-head active certificate only to recover
        // current Authority binding; content endpoints remain fail-closed.
        const refreshed = record(await relay.certificate(), "certificate");
        const certificate = record(refreshed.certificate, "certificate");
        relay = new PdsRelayClient({
          baseUrl: secret.relayUrl,
          identity: relayIdentity(canonicalizePdsJson(certificate))
        });
        const lifecycle = record(await relay.lifecycle(), "lifecycle");
        const head = record(lifecycle.authority_head, "authority head");
        if (
          typeof head.sequence !== "string" ||
          typeof head.hash !== "string" ||
          !head.statement
        )
          throw new TypeError("PdsCryptoAuthorityError");
        const headStatement = record(
          typeof head.statement === "string"
            ? parseCanonicalPdsJson(head.statement)
            : head.statement,
          "authority head statement"
        );
        const headAuthorization = record(
          headStatement.authorization,
          "authority head authorization"
        );
        if (pdsFinalizedStatementHash(headStatement as never) !== head.hash)
          throw new TypeError("PdsCryptoAuthorityError");
        validatePdsGroupStatement(headStatement as never, {
          authorizationPublicKey: resolvePdsLifecycleAuthorizationPublicKey(
            secret,
            headAuthorization.signerKeyId
          ),
          authorityPublicKey: secret.authority.publicKey,
          expectedGroupId: secret.groupId,
          expectedSequence: head.sequence
        });
        const controls = Array.isArray(lifecycle.controls)
          ? lifecycle.controls
          : (() => {
              throw new TypeError("PdsCryptoAuthorityError");
            })();
        const floors = Array.isArray(lifecycle.deletion_floors)
          ? lifecycle.deletion_floors.map((floor) => {
              const item = record(floor, "deletion floor");
              if (
                typeof item.logicalMemoryId !== "string" ||
                typeof item.deletionFloorToken !== "string"
              )
                throw new TypeError("PdsCryptoAuthorityError");
              return {
                logicalMemoryId: item.logicalMemoryId,
                deletionFloorToken: item.deletionFloorToken
              };
            })
          : (() => {
              throw new TypeError("PdsCryptoAuthorityError");
            })();
        for (const item of controls) {
          const control = record(item, "lifecycle control");
          if (
            (control.kind !== "tombstone" &&
              control.kind !== "resolve-conflict") ||
            typeof control.record !== "object"
          )
            throw new TypeError("PdsCryptoAuthorityError");
          const tombstone = record(control.record, "tombstone control");
          const authorization = record(
            tombstone.authorization,
            "authorization"
          );
          const validation = {
            authorizationPublicKey: resolvePdsLifecycleAuthorizationPublicKey(
              secret,
              authorization.signerKeyId
            ),
            authorityPublicKey: secret.authority.publicKey,
            expectedAuthorizationKeyId: authorization.signerKeyId as string,
            expectedAuthorityKeyId: secret.authority.keyId,
            expectedGroupId: secret.groupId
          };
          if (control.kind === "tombstone")
            validatePdsTombstone(tombstone, validation);
          else validatePdsConflictResolution(tombstone, validation);
          const statement = record(control.statement, "lifecycle statement");
          // The same enrolled author signs the control and its statement.
          // The receiving device may be a different member.
          validatePdsGroupStatement(statement as never, validation);
          validatePdsLifecycleStatementBinding(
            control.kind,
            tombstone,
            statement
          );
        }
        await input.repository.applyPdsDeletionFloors({
          userId: secret.userId,
          groupId: secret.groupId,
          floors
        });
        const reconciled = await input.repository.reconcilePdsRestore({
          groupId: secret.groupId,
          deviceId: runtime.recipient.deviceId,
          authorityHead: head.hash,
          authoritySequence: head.sequence,
          lifecycleHighWater:
            controls.length &&
            typeof record(controls.at(-1), "control").sequence === "string"
              ? (record(controls.at(-1), "control").sequence as string)
              : "0"
        });
        if (!reconciled.accepted)
          throw new TypeError("PdsCryptoAuthorityError");
        if (
          typeof input.repository.refreshPdsCheckpointRecipients === "function"
        ) {
          await input.repository.refreshPdsCheckpointRecipients({
            userId: secret.userId,
            groupId: secret.groupId
          });
        }
        for (const item of controls) {
          const control = record(item, "lifecycle control");
          if (control.kind !== "tombstone") continue;
          const tombstone = record(control.record, "tombstone control");
          const draft = record(tombstone.draft, "tombstone draft");
          if (
            typeof draft.groupId !== "string" ||
            typeof control.record !== "object" ||
            typeof control.statement !== "object"
          )
            throw new TypeError("PdsCryptoAuthorityError");
          const tombstoneHash = createHash("sha256")
            .update(canonicalizePdsJson(tombstone))
            .digest("base64url");
          const unsigned = {
            protocol: PDS_PROTOCOL,
            groupId: secret.groupId,
            tombstoneHash,
            deviceId: runtime.recipient.deviceId,
            statementHash: pdsFinalizedStatementHash(
              record(control.statement, "tombstone statement") as never
            ),
            ackedAt: new Date().toISOString()
          };
          await relay.acknowledgeTombstone({
            ...unsigned,
            signature: {
              signerKeyId: runtime.recipient.signingKeyId,
              signature: signPdsRecord("tombstone-ack", unsigned, signingKey)
            }
          });
        }
      },
      async poll() {
        const sources: Array<{
          client: PdsRelayClient;
          mailbox: Record<string, unknown>;
        }> = [
          {
            client: relay,
            mailbox: record(await relay.mailbox(), "mailbox")
          }
        ];
        if (localRelay) {
          sources.unshift({
            client: localRelay,
            mailbox: record(await localRelay.mailbox(), "peer mailbox")
          });
        }
        const incoming = new Map<
          string,
          {
            userId: string;
            groupId: string;
            packageId: string;
            sourceManifestHash: string;
            transportId: string;
          }
        >();
        for (const source of sources) {
          const transports = Array.isArray(source.mailbox.transports)
            ? source.mailbox.transports
            : [];
          for (const value of transports) {
            const transport = record(value, "mailbox transport");
            if (
              typeof transport.transportId !== "string" ||
              typeof transport.packageId !== "string" ||
              typeof transport.sourceManifestHash !== "string"
            ) {
              throw new TypeError("PDS mailbox transport is invalid");
            }
            if (!incoming.has(transport.transportId)) {
              inboundRoutes.set(transport.transportId, source.client);
              incoming.set(transport.transportId, {
                userId: secret.userId,
                groupId: secret.groupId,
                packageId: transport.packageId,
                sourceManifestHash: transport.sourceManifestHash,
                transportId: transport.transportId
              });
            }
          }
        }
        return [...incoming.values()];
      },
      async acknowledge(work) {
        const downloadedPackage = downloaded.get(work.inboxId);
        if (!downloadedPackage) throw new Error("PdsRelayRetryableError");
        const { pkg, transport, client } = downloadedPackage;
        const relayAcceptedAt = transport.relayAcceptedAt;
        if (typeof relayAcceptedAt !== "string") {
          throw new TypeError("PDS relay receipt is invalid");
        }
        const unsigned = {
          protocol: PDS_PROTOCOL,
          groupId: work.groupId,
          transportId: pkg.header.transportId,
          packageId: work.packageId,
          sourceManifestHash: work.sourceManifestHash,
          recipientDeviceId: runtime.recipient.deviceId,
          intendedRecipientSnapshotHash:
            pkg.header.intendedRecipientSnapshotHash,
          relayAcceptedAt,
          ackedAt: new Date().toISOString(),
          result: "materialized"
        };
        const ack = {
          ...unsigned,
          signature: {
            signerKeyId: runtime.recipient.signingKeyId,
            signature: signPdsRecord("package-ack", unsigned, signingKey)
          }
        };
        await client.acknowledge(ack);
        if (work.sourceSequence !== undefined) {
          await Promise.all([
            advancePdsReceivedSourceCursor(
              client,
              work.originDeviceId,
              work.sourceSequence
            ),
            ...(client === relay
              ? []
              : [
                  advancePdsReceivedSourceCursor(
                    relay,
                    work.originDeviceId,
                    work.sourceSequence
                  )
                ])
          ]);
        }
        downloaded.delete(work.inboxId);
      },
      async materialize(work) {
        // Fetch current Authority-authenticated lifecycle before any package bytes.
        const lifecycle = record(await relay.lifecycle(), "lifecycle");
        const deletionFloors = Array.isArray(lifecycle.deletion_floors)
          ? lifecycle.deletion_floors.map((floor) => {
              const item = record(floor, "deletion floor");
              if (
                typeof item.logicalMemoryId !== "string" ||
                typeof item.deletionFloorToken !== "string"
              )
                throw new TypeError("PdsCryptoAuthorityError");
              return {
                logicalMemoryId: item.logicalMemoryId,
                deletionFloorToken: item.deletionFloorToken
              };
            })
          : (() => {
              throw new TypeError("PdsCryptoAuthorityError");
            })();
        await input.repository.applyPdsDeletionFloors({
          userId: secret.userId,
          groupId: secret.groupId,
          floors: deletionFloors
        });
        const transportId = await input.repository.getPdsInboundTransport({
          groupId: work.groupId,
          packageId: work.packageId
        });
        if (!transportId) throw new Error("PdsRelayRetryableError");
        const sourceClient = inboundRoutes.get(transportId) ?? relay;
        const metadata = record(
          await sourceClient.transport(transportId),
          "transport metadata"
        );
        const header = metadata.header;
        const envelopes = metadata.envelopes;
        const transport = record(metadata.transport, "transport receipt");
        const count = Number(record(header, "header").chunkCount);
        if (!Number.isSafeInteger(count) || count < 1)
          throw new TypeError("PdsCryptoPackageError");
        const chunks = await Promise.all(
          Array.from(
            { length: count },
            async (_, index) =>
              record(
                await sourceClient.chunk(transportId, String(index)),
                "chunk response"
              ).chunk
          )
        );
        const pkg = parsePdsSessionPackageJson(
          canonicalizePdsJson({
            header,
            envelopes,
            chunks,
            packageDigest: pdsSessionPackageDigest({
              header: header as PdsSessionPackage["header"],
              envelopes: envelopes as PdsSessionPackage["envelopes"],
              chunks: chunks as PdsSessionPackage["chunks"]
            })
          })
        );
        const servingRuntime = runtimeForServing(pkg.header.servingDeviceId);
        const decrypted = decryptPdsEncryptedPayloadPackage(
          canonicalizePdsJson(pkg),
          {
            runtime: servingRuntime,
            recipientKemPrivateKey: secret.device.kemPrivateSeed
          }
        );
        const plaintextRecord = record(
          parseCanonicalPdsJson(
            Buffer.from(decrypted.plaintext).toString("utf8")
          ),
          "decrypted package payload"
        );
        if (
          typeof plaintextRecord.revision === "object" &&
          plaintextRecord.revision !== null &&
          (plaintextRecord.revision as Record<string, unknown>).protocol ===
            PERSONAL_CONFIGURATION_PROTOCOL
        ) {
          if (!configuration)
            throw new PdsConfigurationCompatibilityError("source_context_v1", [
              secret.device.id
            ]);
          const author = servingRuntime.serving;
          const verified = verifyPersonalConfigurationRecord(
            personalConfigurationRecordSchema.parse(plaintextRecord),
            {
              groupId: secret.groupId,
              deviceId: author.deviceId,
              signingKeyId: author.signingKeyId,
              publicKey: author.signingPublicKey
            }
          );
          const hash = personalConfigurationRecordHash(verified);
          if (
            work.groupId !== secret.groupId ||
            personalConfigurationPackageId(hash, pkg.header.transportId) !==
              work.packageId ||
            pkg.header.packageId !== work.packageId ||
            work.sourceManifestHash !== hash ||
            pkg.header.sourceManifestHash !== hash ||
            pkg.header.originDeviceId !== author.deviceId ||
            pkg.header.servingSigningKeyId !== author.signingKeyId
          )
            throw new TypeError("PdsCryptoConfigurationTransportIdentityError");
          await configuration.retainVerified(verified);
          downloaded.set(work.inboxId, {
            pkg,
            transport,
            client: sourceClient
          });
          return {
            kind: "configuration" as const,
            userId: secret.userId,
            originDeviceId: author.deviceId
          };
        }
        if (
          typeof plaintextRecord.revision === "object" &&
          plaintextRecord.revision !== null &&
          (plaintextRecord.revision as Record<string, unknown>).protocol ===
            PDS_PROJECT_SELECTION_PROTOCOL
        ) {
          const verified = (() => {
            try {
              const candidate =
                pdsProjectSelectionRecordSchema.parse(plaintextRecord);
              const author = servingRuntime.serving;
              const verified = verifyPdsProjectSelection(candidate, {
                groupId: secret.groupId,
                deviceId: author.deviceId,
                signingKeyId: author.signingKeyId,
                publicKey: author.signingPublicKey
              });
              const hash = createHash("sha256")
                .update(canonicalizePdsJson(verified))
                .digest("base64url");
              if (
                work.groupId !== secret.groupId ||
                pdsProjectSelectionPackageId(hash, pkg.header.transportId) !==
                  work.packageId ||
                hash !== work.sourceManifestHash ||
                pkg.header.packageId !== work.packageId ||
                pkg.header.sourceManifestHash !== hash ||
                pkg.header.originDeviceId !== author.deviceId
              )
                throw new TypeError("PdsCryptoIdentityError");
              return verified;
            } catch {
              throw new TypeError("PdsCryptoProjectSelectionError");
            }
          })();
          await input.repository.personalProjectSelections.appendVerified({
            userId: secret.userId,
            record: verified
          });
          downloaded.set(work.inboxId, {
            pkg,
            transport,
            client: sourceClient
          });
          return {
            kind: "project_selection" as const,
            userId: secret.userId,
            originDeviceId: servingRuntime.serving.deviceId
          };
        }
        // Artifact records wrap the signed manifest and payload. Source
        // packages carry their protocol at the root instead.
        if (
          typeof plaintextRecord.manifest === "object" &&
          plaintextRecord.manifest !== null &&
          (plaintextRecord.manifest as Record<string, unknown>).protocol ===
            PDS_ARTIFACT_PROTOCOL
        ) {
          const unverifiedArtifact = parsePdsArtifactRecordJson(
            decrypted.plaintext
          );
          const producerCertificate = secret.recipientCertificates
            .map((value) => record(parseCanonicalPdsJson(value), "certificate"))
            .find(
              (value) =>
                value.deviceId ===
                  unverifiedArtifact.manifest.producerDeviceId &&
                value.deviceSigningKeyId ===
                  unverifiedArtifact.manifest.producerSigningKeyId &&
                typeof value.deviceSigningPublicKey === "string"
            );
          if (
            !producerCertificate ||
            pkg.header.originDeviceId !==
              unverifiedArtifact.manifest.producerDeviceId ||
            pkg.header.servingDeviceId !==
              unverifiedArtifact.manifest.producerDeviceId ||
            pkg.header.servingSigningKeyId !==
              unverifiedArtifact.manifest.producerSigningKeyId
          ) {
            throw new TypeError("PdsCryptoAuthorityError");
          }
          const artifact = verifyPdsArtifactRecord(
            unverifiedArtifact,
            producerCertificate.deviceSigningPublicKey as string
          );
          const canonicalArtifact = canonicalizePdsJson(artifact);
          const artifactManifestHash = createHash("sha256")
            .update(canonicalArtifact)
            .digest("base64url");
          if (
            artifact.manifest.artifactId !== work.packageId ||
            work.groupId !== secret.groupId ||
            artifact.manifest.groupId !== work.groupId ||
            pkg.header.packageId !== artifact.manifest.artifactId ||
            pkg.header.sourceManifestHash !== work.sourceManifestHash ||
            artifactManifestHash !== work.sourceManifestHash
          ) {
            throw new Error("PdsCryptoIdentityError");
          }
          // Only the authenticated group authority can confirm completion.
          // A transport receipt or a signed generation alone is insufficient.
          let verifiedCompletionId: string | undefined;
          if (
            artifact.payload.artifactClass === "memory_embedding/v1" &&
            artifact.payload.items.some((item) => item.processing)
          ) {
            const {
              artifactId,
              workIdentity,
              claimGeneration,
              producerDeviceId,
              compatibilityContractHash
            } = artifact.manifest;
            if (
              !(await relay.verifyEmbeddingCompletion({
                artifactId,
                workIdentity,
                claimGeneration,
                producerDeviceId,
                compatibilityContractHash
              }))
            )
              throw new TypeError("PdsCryptoEmbeddingClaimError");
            verifiedCompletionId = artifactId;
          }
          const encryptedArtifactEnvelope =
            await input.envelopeEncryptionProvider.encrypt({
              plaintext: canonicalizePdsJson(pkg),
              scope: {
                tenantId: secret.userId,
                objectClass: "pds_inbound_artifact"
              },
              provenance: {
                rowFamily: "pds_portable_artifacts",
                sourceTable: "pds_portable_artifacts",
                sourceId: artifact.manifest.artifactId
              },
              ciphertextLocation: "pds_portable_artifacts",
              aad: {
                ownerUserId: secret.userId,
                groupId: secret.groupId,
                artifactId: artifact.manifest.artifactId
              }
            });
          const imported = await input.repository.importPdsPortableArtifact({
            userId: secret.userId,
            groupId: secret.groupId,
            inboxId: work.inboxId,
            workerId: work.workerId,
            transportManifestHash: artifactManifestHash,
            record: artifact,
            verifiedCompletionId,
            encryptedEnvelope: encryptedArtifactEnvelope
          });
          downloaded.set(work.inboxId, {
            pkg,
            transport,
            client: sourceClient
          });
          return {
            kind: "artifact" as const,
            userId: secret.userId,
            originDeviceId: artifact.manifest.producerDeviceId,
            artifactState: imported.state
          };
        }
        if (plaintextRecord.protocol !== PDS_PROTOCOL) {
          throw new TypeError("PdsCryptoPackageError");
        }
        const manifest = (() => {
          try {
            return verifyAndDecryptPdsSessionSourcePackage(
              canonicalizePdsJson(pkg),
              {
                runtime: servingRuntime,
                recipientKemPrivateKey: secret.device.kemPrivateSeed,
                deletionFloors
              }
            );
          } catch (error) {
            throw new TypeError("PdsCryptoPackageError", { cause: error });
          }
        })();
        if (
          manifest.packageId !== work.packageId ||
          pkg.header.sourceManifestHash !== work.sourceManifestHash
        ) {
          throw new Error("PdsCryptoIdentityError");
        }
        const repositoryAssignment = (() => {
          try {
            return verifyPdsRepositoryAssignmentWithKeyHistory(
              manifest.repositoryAssignment,
              manifest.contentEpoch,
              {
                currentEpoch: secret.groupSecrets.currentEpoch,
                projectKey: secret.groupSecrets.projectAliasKey,
                historicalProjectKeys: secret.historicalProjectKeys
              }
            );
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes("key epoch is unavailable")
            )
              throw error;
            throw new TypeError("PdsCryptoRepositoryAssignmentError", {
              cause: error
            });
          }
        })();
        const encryptedEnvelope =
          await input.envelopeEncryptionProvider.encrypt({
            plaintext: canonicalizePdsJson(pkg),
            scope: {
              tenantId: secret.userId,
              objectClass: "pds_inbound_package"
            },
            provenance: {
              rowFamily: "pds_retained_packages",
              sourceTable: "pds_retained_packages",
              sourceId: manifest.packageId
            },
            ciphertextLocation: "pds_retained_packages",
            aad: {
              ownerUserId: secret.userId,
              groupId: secret.groupId,
              packageId: manifest.packageId
            }
          });
        const retained = await input.repository.retainPdsInboundPackage({
          userId: secret.userId,
          groupId: secret.groupId,
          inboxId: work.inboxId,
          packageId: manifest.packageId,
          sourceManifestHash: pkg.header.sourceManifestHash,
          sourceLogicalSessionId: isPdsSessionCheckpointManifest(manifest)
            ? manifest.sourceSession.logicalSessionId
            : manifest.closedSession.logicalSessionId,
          ...(manifest.sourceContext
            ? {
                sourceContextHash: createHash("sha256")
                  .update(canonicalizePdsJson(manifest.sourceContext))
                  .digest("base64url")
              }
            : {}),
          originDeploymentId: manifest.originDeploymentId,
          originDeviceId: manifest.originDeviceId,
          sourceSequence: manifest.sourceSequence,
          logicalMemoryId: manifest.logicalMemoryId,
          deletionFloorToken: manifest.deletionFloorToken,
          sourceFingerprint: manifest.sourceFingerprint,
          sourceClosureHash: manifest.sourceClosureHash,
          ...(isPdsSessionCheckpointManifest(manifest)
            ? {
                sourceProfile: "cumulative_checkpoint" as const,
                checkpoint: manifest.checkpoint
              }
            : {}),
          encryptedEnvelope
        });
        if (retained.state === "revoked")
          throw new Error("PdsCryptoFloorError");
        if (isPdsSessionCheckpointManifest(manifest)) {
          const checkpointInput = pdsCheckpointMaterializationSource(
            secret.groupId,
            manifest,
            repositoryAssignment
          );
          const result = await input.repository.materializePdsSessionCheckpoint(
            {
              workerId: work.workerId,
              inboxId: work.inboxId,
              userId: secret.userId,
              groupId: secret.groupId,
              retainedPackageId: retained.retainedPackageId,
              packageId: manifest.packageId,
              sourceManifestHash: pkg.header.sourceManifestHash,
              sourceFingerprint: manifest.sourceFingerprint,
              closureHash: manifest.sourceClosureHash,
              logicalMemoryId: manifest.logicalMemoryId,
              deletionFloorToken: manifest.deletionFloorToken,
              originDeploymentId: manifest.originDeploymentId,
              originDeviceId: manifest.originDeviceId,
              sourceSequence: manifest.sourceSequence,
              sourceCheckpointAt: new Date(manifest.originSignedAt),
              observedAt: new Date(),
              checkpoint: manifest.checkpoint,
              profileTransition: manifest.profileTransition,
              ...checkpointInput
            }
          );
          if (!result.deferred && !result.conflict)
            downloaded.set(work.inboxId, {
              pkg,
              transport,
              client: sourceClient
            });
          return {
            kind: "checkpoint" as const,
            userId: secret.userId,
            retainedPackageId: retained.retainedPackageId,
            originDeviceId: manifest.originDeviceId,
            sourceSequence: manifest.sourceSequence,
            state: result.state,
            conflict: result.conflict,
            deferred: result.deferred
          };
        }
        const session = await materializePdsSession(
          input.repository,
          secret.userId,
          secret.groupId,
          manifest,
          repositoryAssignment,
          retained.retainedPackageId
        );
        downloaded.set(work.inboxId, {
          pkg,
          transport,
          client: sourceClient
        });
        return {
          userId: secret.userId,
          retainedPackageId: retained.retainedPackageId,
          localSessionId: session.id,
          sourceFingerprint: manifest.sourceFingerprint,
          closureHash: manifest.sourceClosureHash,
          originDeploymentId: manifest.originDeploymentId,
          originDeviceId: manifest.originDeviceId,
          sourceSequence: manifest.sourceSequence,
          sourceClosedAt: new Date(manifest.closedSession.sourceClosedAt),
          observedAt: new Date(),
          sourceItemIds: session.itemIds,
          closedProfileTransition: manifest.profileTransition,
          pdsRepositoryAssignment: manifest.repositoryAssignment,
          sourceLogicalSessionId: manifest.closedSession.logicalSessionId,
          ...(manifest.sourceContext
            ? { sourceContext: manifest.sourceContext }
            : {})
        };
      }
    };
  } catch {
    return null;
  }
};

/** Operator-managed or Desktop-bridge runtime. Secret bytes never enter worker configuration. */
export const createPdsWorkerRuntimeFromEnvironment = (
  input: PdsRuntimeFactoryInput
): PdsWorkerSecureRuntime | null => {
  const secret = resolvePdsProviderRuntimeSecret(
    input.environment ?? process.env
  );
  return secret ? createPdsWorkerRuntimeFromSecret(input, secret) : null;
};

/**
 * Keeps the worker running while Desktop enrollment atomically replaces the
 * keychain-backed runtime. One provider read is pinned for each reconciliation
 * cycle so an epoch cannot change halfway through a package operation.
 */
/**
 * How long the worker trusts a "no runtime secret" answer. Without it, every
 * reconciliation cycle on an unpaired device starts a provider process. A new
 * pairing notification invalidates this cached result immediately.
 */
export const PDS_WORKER_MISSING_SECRET_RECHECK_MS = 15_000;

export const createReloadablePdsWorkerRuntimeFromEnvironment = (
  input: PdsRuntimeFactoryInput & {
    resolveSecret?: (
      environment: NodeJS.ProcessEnv
    ) => RuntimeSecret | null | Promise<RuntimeSecret | null>;
    createRuntime?: (
      input: PdsRuntimeFactoryInput,
      secret: RuntimeSecret
    ) => PdsWorkerSecureRuntime | null;
    now?: () => number;
  }
): PdsWorkerSecureRuntime | null => {
  const environment = input.environment ?? process.env;
  if (!resolvePersonalDeviceSyncEnabled(environment)) return null;
  const provider = environment.PDS_SECRET_PROVIDER?.trim();
  if (provider !== "headless") return null;
  const resolveSecret =
    input.resolveSecret ?? resolvePdsProviderRuntimeSecretAsync;
  const createRuntime = input.createRuntime ?? createPdsWorkerRuntimeFromSecret;
  const now = input.now ?? Date.now;
  let runtimeFingerprint: string | null = null;
  let cycleRuntime: PdsWorkerSecureRuntime | null = null;
  let missingUntil = 0;
  let pending: Promise<PdsWorkerSecureRuntime | null> | null = null;
  let configurationVersion = 0;

  const readCycleRuntime = async (): Promise<PdsWorkerSecureRuntime | null> => {
    let secret: RuntimeSecret | null;
    let version: number;
    do {
      version = configurationVersion;
      secret = await resolveSecret(environment);
      // Do not cache a result from before a pairing update.
    } while (version !== configurationVersion);
    if (!secret) {
      runtimeFingerprint = null;
      cycleRuntime = null;
      missingUntil = now() + PDS_WORKER_MISSING_SECRET_RECHECK_MS;
      return null;
    }
    missingUntil = 0;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(secret))
      .digest("base64url");
    if (fingerprint !== runtimeFingerprint) {
      cycleRuntime = createRuntime(input, secret);
      runtimeFingerprint = cycleRuntime ? fingerprint : null;
    }
    return cycleRuntime;
  };

  // A present secret is read once per cycle, so an epoch cannot change halfway
  // through a package operation. Concurrent callers share that one read.
  const resolveCycleRuntime = (): Promise<PdsWorkerSecureRuntime | null> => {
    if (!cycleRuntime && now() < missingUntil) return Promise.resolve(null);
    if (pending) return pending;
    const current: Promise<PdsWorkerSecureRuntime | null> =
      readCycleRuntime().finally(() => {
        if (pending === current) pending = null;
      });
    pending = current;
    return current;
  };

  const requiredRuntime = (): PdsWorkerSecureRuntime => {
    if (!cycleRuntime) {
      throw new Error("PdsSecureRuntimeUnavailableError");
    }
    return cycleRuntime;
  };

  return {
    invalidateConfiguration() {
      configurationVersion += 1;
      missingUntil = 0;
    },
    async heartbeatGroups() {
      const runtime = await resolveCycleRuntime();
      return runtime ? ((await runtime.heartbeatGroups?.()) ?? []) : [];
    },
    async refreshPeerRoutes() {
      await requiredRuntime().refreshPeerRoutes?.();
    },
    async reconcileArtifacts() {
      return (await requiredRuntime().reconcileArtifacts?.()) ?? 0;
    },
    async publishArtifact(work) {
      const runtime = requiredRuntime();
      if (!runtime.publishArtifact)
        throw new Error("PdsArtifactRuntimeUnavailableError");
      return runtime.publishArtifact(work);
    },
    async reconcilePersonalConfiguration() {
      return (await requiredRuntime().reconcilePersonalConfiguration?.()) ?? 0;
    },
    async reconcileProjectSelections() {
      return (await requiredRuntime().reconcileProjectSelections?.()) ?? 0;
    },
    async publish(input) {
      return await requiredRuntime().publish(input);
    },
    async outboundState(input) {
      return await requiredRuntime().outboundState(input);
    },
    async waitForWake(signal) {
      const runtime = await resolveCycleRuntime();
      if (!runtime) return;
      await runtime.waitForWake?.(signal);
    },
    async pollLifecycle() {
      await requiredRuntime().pollLifecycle?.();
    },
    async poll() {
      return await requiredRuntime().poll();
    },
    async acknowledge(input) {
      await requiredRuntime().acknowledge?.(input);
    },
    async materialize(input) {
      return await requiredRuntime().materialize(input);
    }
  };
};

export const materializePdsSession = async (
  repository: MemorySourceRepository,
  userId: string,
  groupId: string,
  manifest: PdsSessionManifest,
  repositoryAssignment: RepositoryAssignment,
  retainedPackageId?: string
): Promise<{ id: string; itemIds: string[] }> => {
  const existing = await repository.getPdsClosedReplicaSource({
    originDeploymentId: manifest.originDeploymentId,
    originDeviceId: manifest.originDeviceId,
    logicalSessionId: manifest.closedSession.logicalSessionId,
    externalSessionId: manifest.closedSession.externalSessionId,
    userId,
    groupId,
    sourceFingerprint: manifest.sourceFingerprint,
    closureHash: manifest.sourceClosureHash
  });
  if (existing) return existing;
  const identity = manifest.sourceFingerprint ?? manifest.sourceClosureHash;
  if (
    manifest.sourceContext &&
    (!retainedPackageId || !repository.createVerifiedPdsSourceSession)
  )
    throw new PdsConfigurationCompatibilityError("source_context_v1", [
      manifest.originDeviceId
    ]);
  const sessionInput = {
    replicatedRepositoryAssignment: repositoryAssignment,
    cwd: manifest.repositoryAssignment.capturedCwd ?? undefined,
    externalSessionId: manifest.closedSession.externalSessionId,
    forkedFromExternalThreadId:
      manifest.closedSession.forkedFromExternalThreadId ?? undefined,
    sourceCreatedAt: manifest.closedSession.sourceCreatedAt,
    sourceRuntime: "codex" as const,
    captureMethod: "transcript" as const,
    metadata: {
      pds: {
        repositoryAssignment: manifest.repositoryAssignment,
        groupId,
        originDeploymentId: manifest.originDeploymentId,
        originDeviceId: manifest.originDeviceId,
        sourceSequence: manifest.sourceSequence
      }
    }
  };
  const session =
    retainedPackageId && repository.createVerifiedPdsSourceSession
      ? await repository.createVerifiedPdsSourceSession({
          userId,
          groupId,
          retainedPackageId,
          sourceLogicalSessionId: manifest.closedSession.logicalSessionId,
          ...(manifest.sourceContext
            ? { sourceContext: manifest.sourceContext }
            : {}),
          deferSourceContextProjection: true,
          session: sessionInput
        })
      : await repository.createCapturedSession(
          { userId },
          {
            ...sessionInput,
            idempotencyKey: `pds-session:${groupId}:${identity}`,
            logicalSessionId: manifest.closedSession.logicalSessionId,
            sourceHash: `pds:${identity}`
          }
        );
  const sourceItems = manifest.rawClosure.records.map((raw, index) => {
    const payload = parseCanonicalPdsJson(
      Buffer.from(raw.payload, "base64url").toString("utf8")
    ) as {
      actor?: unknown;
      content?: unknown;
      metadata?: unknown;
      type?: unknown;
    };
    const actor = typeof payload.actor === "string" ? payload.actor : "system";
    const type = typeof payload.type === "string" ? payload.type : "message";
    const content = typeof payload.content === "string" ? payload.content : "";
    const metadata =
      payload.metadata &&
      typeof payload.metadata === "object" &&
      !Array.isArray(payload.metadata)
        ? payload.metadata
        : {};
    return {
      sessionId: session.id,
      sourceKind: manifest.closedSession.sourceAdapter,
      sourceAdapterVersion: manifest.closedSession.sourceAdapterVersion,
      sourceTransport: "pds_relay",
      externalSessionId: manifest.closedSession.externalSessionId,
      externalThreadId: manifest.closedSession.externalSessionId,
      sourceRecordType: type,
      sourceEventType: type,
      sourceSequence: index,
      externalItemId: raw.sourceNativeItemId,
      eventTime: raw.sourceTimestamp,
      observedAt: raw.observedAt,
      rawJson: { type, role: actor, content },
      ...(content ? { rawText: content } : {}),
      sourceHash: raw.payloadHash,
      idempotencyKey: `pds-item:${groupId}:${identity}:${raw.ordinal}`,
      metadata: {
        ...metadata,
        transcriptType: type,
        sourceRole: actor,
        pds: {
          originDeviceId: manifest.originDeviceId,
          sourceSequence: manifest.sourceSequence
        }
      }
    };
  });
  const terminalOrdinal = manifest.rawClosure.records.length;
  const terminalTimestamp = manifest.closedSession.sourceClosedAt;
  sourceItems.push({
    sessionId: session.id,
    sourceKind: manifest.closedSession.sourceAdapter,
    sourceAdapterVersion: manifest.closedSession.sourceAdapterVersion,
    sourceTransport: "pds_relay",
    externalSessionId: manifest.closedSession.externalSessionId,
    externalThreadId: manifest.closedSession.externalSessionId,
    sourceRecordType: "pds_session_closed",
    sourceEventType: "pds_session_closed",
    sourceSequence: terminalOrdinal,
    externalItemId: `pds-terminal:${identity}`,
    eventTime: terminalTimestamp,
    observedAt: terminalTimestamp,
    rawJson: {
      type: "pds_session_closed",
      role: "system",
      content: ""
    },
    sourceHash: manifest.sourceClosureHash,
    idempotencyKey: `pds-terminal:${groupId}:${identity}`,
    metadata: {
      transcriptType: "pds_session_closed",
      sourceRole: "system",
      pds: {
        originDeviceId: manifest.originDeviceId,
        sourceSequence: manifest.sourceSequence
      }
    }
  });
  const items = await repository.createConversationItems(
    { userId },
    {
      items: sourceItems
    }
  );
  return { id: session.id, itemIds: items.map((item) => item.id) };
};

/** Converts only authenticated checkpoint records; the DB receiver owns atomic append. */
export const pdsCheckpointMaterializationSource = (
  groupId: string,
  manifest: PdsSessionCheckpointManifest,
  repositoryAssignment: RepositoryAssignment
): {
  sourceSession: PdsCheckpointSessionInput;
  sourceItems: PdsCheckpointConversationItem[];
} => {
  const identity = manifest.sourceFingerprint;
  const source = manifest.sourceSession;
  return {
    sourceSession: {
      sourceLogicalSessionId: source.logicalSessionId,
      ...(manifest.sourceContext
        ? { sourceContext: manifest.sourceContext }
        : {}),
      replicatedRepositoryAssignment: repositoryAssignment,
      cwd: manifest.repositoryAssignment.capturedCwd ?? undefined,
      pdsRepositoryAssignment: manifest.repositoryAssignment,
      logicalSessionId: source.logicalSessionId,
      externalSessionId: source.externalSessionId,
      ...(source.forkedFromExternalThreadId
        ? { forkedFromExternalThreadId: source.forkedFromExternalThreadId }
        : {}),
      sourceCreatedAt: source.sourceCreatedAt,
      sourceRuntime: source.sourceRuntime,
      sourceKind: source.sourceAdapter,
      sourceAdapterVersion: source.sourceAdapterVersion,
      captureMethod: "transcript",
      ...(source.sourceTitle ? { sourceTitle: source.sourceTitle } : {})
    },
    sourceItems: manifest.rawClosure.records.map((raw, index) => {
      const payload = record(
        parseCanonicalPdsJson(
          Buffer.from(raw.payload, "base64url").toString("utf8")
        ),
        "checkpoint source item"
      );
      const actor =
        typeof payload.actor === "string" ? payload.actor : "system";
      const type = typeof payload.type === "string" ? payload.type : "message";
      const content =
        typeof payload.content === "string" ? payload.content : "";
      const metadata = record(payload.metadata, "checkpoint source metadata");
      return {
        sourceKind: source.sourceAdapter,
        sourceAdapterVersion: source.sourceAdapterVersion,
        sourceTransport: "pds_relay",
        externalSessionId: source.externalSessionId,
        externalThreadId: source.externalSessionId,
        sourceRecordType: type,
        sourceEventType: type,
        sourceSequence: index,
        externalItemId: raw.sourceNativeItemId,
        eventTime: raw.sourceTimestamp,
        observedAt: raw.observedAt,
        rawJson: { type, role: actor, content },
        rawText: content,
        sourceHash: raw.payloadHash,
        idempotencyKey: `pds-item:${groupId}:${identity}:${raw.ordinal}`,
        metadata: {
          ...metadata,
          transcriptType: type,
          sourceRole: actor,
          pds: { originDeviceId: manifest.originDeviceId }
        }
      };
    })
  };
};
