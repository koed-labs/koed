import type { PdsConfigurationCapabilityRecord } from "@koed-labs/shared";
import type { PdsClosureSource } from "@koed-labs/db";
import {
  aiClientSourceAdapterRegistry,
  PdsRelayClient,
  requirePdsConfigurationCapability,
  createPdsRepositoryAssignmentFromSourceContext
} from "@koed-labs/shared";
import {
  pdsRepositoryKeyHistorySchema,
  resolvePersonalDeviceSyncEnabled
} from "@koed-labs/shared";
import { createPdsRepositoryAssignment } from "@koed-labs/shared";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import {
  canonicalizePdsJson,
  createPdsSessionCheckpointManifest,
  createPdsSessionCheckpointPackage,
  createPdsSessionManifest,
  createPdsSessionPackage,
  createPdsSessionPackageRuntimeContext,
  pdsEd25519PrivateKey,
  pdsEd25519PublicKey,
  PDS_PROJECT_SELECTION_PROTOCOL,
  signPdsProjectSelection
} from "@koed-labs/shared";
import type {
  AiClientSourceRuntime,
  PdsSessionCheckpointManifest,
  PdsSessionPackage
} from "@koed-labs/shared";
import type { PdsAuthoritySigner } from "./routes.js";
import type {
  PdsSecureKeyProvider,
  PdsSecureSourceKeyContext
} from "./local-source.js";

export type PdsSecretResolver = (reference: string) => Promise<string | null>;
const maximumSecretBytes = 2_000_000;

/** Shared API/Worker private runtime schema. Authority private material is forbidden. */
type PdsRuntimeSecret = {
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

type PdsAuthoritySecret = {
  version: 1;
  keyId: string;
  publicKey: string;
  privateSeed: string;
};

const strictString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 1_048_576;

const parseRuntimeSecret = (value: string): PdsRuntimeSecret | null => {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const device = parsed.device as Record<string, unknown> | undefined;
    const authority = parsed.authority as Record<string, unknown> | undefined;
    const recovery = parsed.recovery as Record<string, unknown> | undefined;
    const groupSecrets = parsed.groupSecrets as
      | Record<string, unknown>
      | undefined;
    if (
      (Object.keys(parsed)
        .filter((key) => key !== "historicalProjectKeys")
        .sort()
        .join(",") !==
        "authority,certificate,device,groupId,groupSecrets,historicalOriginCertificates,recipientCertificates,recovery,relayUrl,userId,version" &&
        Object.keys(parsed)
          .filter((key) => key !== "historicalProjectKeys")
          .sort()
          .join(",") !==
          "authority,certificate,device,groupId,groupSecrets,recipientCertificates,recovery,relayUrl,userId,version") ||
      parsed.version !== 1 ||
      ![
        parsed.userId,
        parsed.relayUrl,
        parsed.groupId,
        parsed.certificate
      ].every(strictString) ||
      !device ||
      !authority ||
      !recovery ||
      !groupSecrets ||
      ![
        "id",
        "originDeploymentId",
        "signingKeyId",
        "signingPrivateSeed",
        "kemKeyId",
        "kemPrivateSeed"
      ].every((key) => strictString(device[key])) ||
      !["keyId", "publicKey", "head"].every((key) =>
        strictString(authority[key])
      ) ||
      Object.keys(recovery).sort().join(",") !==
        "signingKeyId,signingPublicKey" ||
      !["signingKeyId", "signingPublicKey"].every((key) =>
        strictString(recovery[key])
      ) ||
      ![
        "currentEpoch",
        "contentKey",
        "sourceFingerprintKey",
        "tombstoneFloorKey",
        "projectAliasKey"
      ].every((key) => strictString(groupSecrets[key])) ||
      (parsed.historicalProjectKeys !== undefined &&
        !pdsRepositoryKeyHistorySchema.safeParse(parsed.historicalProjectKeys)
          .success) ||
      !Array.isArray(parsed.recipientCertificates) ||
      !parsed.recipientCertificates.every(strictString) ||
      (parsed.historicalOriginCertificates !== undefined &&
        (!Array.isArray(parsed.historicalOriginCertificates) ||
          !parsed.historicalOriginCertificates.every(strictString)))
    )
      return null;
    return parsed as unknown as PdsRuntimeSecret;
  } catch {
    return null;
  }
};

const parseAuthoritySecret = (value: string): PdsAuthoritySigner | null => {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !==
        "keyId,privateSeed,publicKey,version" ||
      parsed.version !== 1 ||
      !strictString(parsed.keyId) ||
      !strictString(parsed.publicKey) ||
      !strictString(parsed.privateSeed)
    ) {
      return null;
    }
    const secret = parsed as PdsAuthoritySecret;
    const privateKey = pdsEd25519PrivateKey(
      secret.privateSeed,
      secret.publicKey
    );
    const publicKey = pdsEd25519PublicKey(secret.publicKey);
    const probe = Buffer.from("koed/pds/authority-key-proof/v1", "utf8");
    if (!verify(null, probe, publicKey, sign(null, probe, privateKey))) {
      return null;
    }
    return {
      keyId: secret.keyId,
      publicKey: secret.publicKey,
      privateKey
    };
  } catch {
    return null;
  }
};

export const pdsSecureProviderEnvironment = (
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

// Runs the provider without blocking the API: lookups happen on request paths
// such as /v1/capabilities, and the provider is a separate process that takes
// about a second to start.
const resolveHeadlessSecret = (
  reference: string,
  environment: NodeJS.ProcessEnv
): Promise<string | null> => {
  const command = environment.PDS_SECRET_PROVIDER_COMMAND?.trim();
  if (
    !command ||
    !/^[^\s\r\n\0]+$/.test(command) ||
    !/^[^\r\n\0]{1,240}$/.test(reference)
  ) {
    return Promise.resolve(null);
  }
  return new Promise<string | null>((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...providerArgs(environment), "get", reference], {
        env: pdsSecureProviderEnvironment(environment),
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
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      resolvePromise(value);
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

const putHeadlessSecret = (
  reference: string,
  value: string,
  environment: NodeJS.ProcessEnv
): boolean => {
  const command = environment.PDS_SECRET_PROVIDER_COMMAND?.trim();
  if (
    !command ||
    !/^[^\s\r\n\0]+$/.test(command) ||
    !/^[^\r\n\0]{1,240}$/.test(reference) ||
    Buffer.byteLength(value, "utf8") > maximumSecretBytes
  ) {
    return false;
  }
  try {
    const result = spawnSync(
      command,
      [...providerArgs(environment), "put", reference],
      {
        input: value,
        encoding: "utf8",
        env: pdsSecureProviderEnvironment(environment),
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 10_000
      }
    );
    return result.status === 0 && !result.error;
  } catch {
    return false;
  }
};

const mintAuthoritySecret = (): string => {
  const key = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk"
  });
  if (typeof key.x !== "string" || typeof key.d !== "string") {
    throw new Error("Could not generate the PDS Authority key.");
  }
  return JSON.stringify({
    version: 1,
    keyId: randomUUID(),
    publicKey: key.x,
    privateSeed: key.d
  } satisfies PdsAuthoritySecret);
};

const runtimeFor = (secret: PdsRuntimeSecret) =>
  createPdsSessionPackageRuntimeContext({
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

/** Retained package bytes must be identical to the strict relay wire form. */
export const serializePdsPackageForEncryptedStorage = (
  value: unknown
): string => canonicalizePdsJson(value);

export interface PdsCheckpointSourceEnvelopeV1 {
  kind: "pds_checkpoint_source_v1";
  manifest: PdsSessionCheckpointManifest;
  package: PdsSessionPackage;
}

/** Keep the immutable signed source manifest with the wire package, encrypted at rest. */
export const serializePdsCheckpointSourceForEncryptedStorage = (input: {
  manifest: PdsSessionCheckpointManifest;
  package: PdsSessionPackage;
}): string =>
  canonicalizePdsJson({
    kind: "pds_checkpoint_source_v1",
    manifest: input.manifest,
    package: input.package
  } satisfies PdsCheckpointSourceEnvelopeV1);

const isAiClientSourceRuntime = (
  value: unknown
): value is AiClientSourceRuntime =>
  aiClientSourceAdapterRegistry.some(
    ({ sourceRuntime }) => sourceRuntime === value
  );

const sourceRepositoryAssignment = (
  source: PdsClosureSource,
  secret: PdsRuntimeSecret
) =>
  source.sourceContext
    ? createPdsRepositoryAssignmentFromSourceContext(
        source.sourceContext.context,
        secret.groupSecrets.currentEpoch,
        secret.groupSecrets.projectAliasKey,
        {
          capturedCwd: source.capturedCwd,
          branchObservation: source.branchObservation
        }
      )
    : createPdsRepositoryAssignment(
        source.repositoryAssignment ?? {
          state: "historical_unresolved",
          version: 1,
          automatic: null,
          override: null,
          effective: null
        },
        secret.groupSecrets.currentEpoch,
        secret.groupSecrets.projectAliasKey,
        {
          capturedCwd: source.capturedCwd,
          branchObservation: source.branchObservation
        }
      );
const sourceContext = (secret: PdsRuntimeSecret): PdsSecureSourceKeyContext => {
  const runtime = runtimeFor(secret);
  const signingKey = pdsEd25519PrivateKey(
    secret.device.signingPrivateSeed,
    runtime.serving.signingPublicKey
  );
  let sourceCapabilities: PdsConfigurationCapabilityRecord[] = [];
  const prepareSourceContextPublication = async () => {
    const relay = new PdsRelayClient({
      baseUrl: secret.relayUrl,
      identity: {
        certificate: secret.certificate,
        deviceId: secret.device.id,
        signingKeyId: secret.device.signingKeyId,
        signingPublicKey: runtime.serving.signingPublicKey,
        signingPrivateSeed: secret.device.signingPrivateSeed
      }
    });
    sourceCapabilities = await relay.configurationCapabilities();
    requireSourceContextRecipients();
  };
  const requireSourceContextRecipients = () => {
    requirePdsConfigurationCapability({
      groupId: secret.groupId,
      authorityHead: secret.authority.head,
      currentEpoch: secret.groupSecrets.currentEpoch,
      authorityPublicKey: secret.authority.publicKey,
      authorityKeyId: secret.authority.keyId,
      activeCertificates: secret.recipientCertificates,
      records: sourceCapabilities,
      feature: "source_context_v1",
      intendedRecipientDeviceIds: runtime.recipients
        .filter((member) => member.deviceId !== secret.device.id)
        .map((member) => member.deviceId)
    });
  };
  return {
    sourceContextVersion: "1",
    prepareSourceContextPublication,
    configurationAuthority: {
      epoch: runtime.epoch,
      head: runtime.authorityHead
    },
    deviceSigningPrivateKeyRef: "desktop-secure-runtime",
    deviceKemPrivateKeyRef: "desktop-secure-runtime",
    groupSecretSetRef: "desktop-secure-runtime",
    originDeploymentId: secret.device.originDeploymentId,
    originDeviceId: secret.device.id,
    signProjectSelection(input) {
      return signPdsProjectSelection(
        {
          ...input,
          protocol: PDS_PROJECT_SELECTION_PROTOCOL,
          groupId: secret.groupId,
          authorDeviceId: secret.device.id,
          authorSigningKeyId: secret.device.signingKeyId
        },
        signingKey
      );
    },
    async buildClosedSessionPackage(input) {
      if (input.source.sourceContext) requireSourceContextRecipients();
      const manifest = createPdsSessionManifest({
        profileTransition: input.closedProfileTransition ?? null,
        ...(input.source.sourceContext
          ? { sourceContext: input.source.sourceContext }
          : {}),
        repositoryAssignment: sourceRepositoryAssignment(input.source, secret),
        runtime,
        originDeploymentId: secret.device.originDeploymentId,
        sourceSequence: input.sourceSequence,
        sourceNativeSessionId: input.source.externalSessionId,
        contentEpoch: secret.groupSecrets.currentEpoch,
        closedSession: {
          closed: true,
          logicalSessionId: input.source.logicalSessionId,
          externalSessionId: input.source.externalSessionId,
          ...(input.source.forkedFromExternalThreadId
            ? {
                forkedFromExternalThreadId:
                  input.source.forkedFromExternalThreadId
              }
            : {}),
          sourceAdapter: input.source.sourceAdapter,
          sourceAdapterVersion: input.source.sourceAdapterVersion,
          captureMethod: "transcript",
          sourceCreatedAt: input.source.sourceCreatedAt,
          sourceClosedAt: input.closedAt.toISOString(),
          observedClosedAt: input.closedAt.toISOString()
        },
        terminalCursor: String(input.items.length),
        items: input.items,
        sourceFingerprintKey: secret.groupSecrets.sourceFingerprintKey,
        tombstoneFloorKey: secret.groupSecrets.tombstoneFloorKey,
        originSigningPrivateKey: signingKey
      });
      const pkg = createPdsSessionPackage({
        runtime,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
        servingSigningPrivateKey: signingKey,
        manifest
      });
      return Promise.resolve({
        package: pkg,
        sourceClosureHash: manifest.sourceClosureHash,
        sourceManifestHash: pkg.header.sourceManifestHash,
        sourceFingerprint: manifest.sourceFingerprint,
        logicalMemoryId: manifest.logicalMemoryId,
        deletionFloorToken: manifest.deletionFloorToken
      });
    },
    async buildCompletedTurnCheckpointPackage(input) {
      if (input.source.sourceContext) requireSourceContextRecipients();
      const sourceRuntime = input.source.sourceRuntime;
      if (!isAiClientSourceRuntime(sourceRuntime)) {
        throw new TypeError("PDS checkpoint source runtime is invalid");
      }
      const sourceSession = {
        logicalSessionId: input.source.logicalSessionId,
        externalSessionId: input.source.externalSessionId,
        ...(input.source.forkedFromExternalThreadId
          ? {
              forkedFromExternalThreadId:
                input.source.forkedFromExternalThreadId
            }
          : {}),
        sourceAdapter: input.source.sourceAdapter,
        sourceAdapterVersion: input.source.sourceAdapterVersion,
        sourceRuntime,
        ...(input.source.title ? { sourceTitle: input.source.title } : {}),
        captureMethod: "transcript" as const,
        sourceCreatedAt: input.source.sourceCreatedAt
      };
      const manifest = createPdsSessionCheckpointManifest({
        profileTransition: input.profileTransition,
        ...(input.source.sourceContext
          ? { sourceContext: input.source.sourceContext }
          : {}),
        repositoryAssignment: sourceRepositoryAssignment(input.source, secret),
        runtime,
        originDeploymentId: secret.device.originDeploymentId,
        sourceSequence: input.sourceSequence,
        sourceNativeSessionId: input.source.externalSessionId,
        contentEpoch: secret.groupSecrets.currentEpoch,
        sourceSession,
        checkpoint: input.checkpoint,
        terminalCursor: String(input.items.length),
        items: input.items,
        sourceFingerprintKey: secret.groupSecrets.sourceFingerprintKey,
        tombstoneFloorKey: secret.groupSecrets.tombstoneFloorKey,
        originSigningPrivateKey: signingKey
      });
      const pkg = createPdsSessionCheckpointPackage({
        runtime,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
        servingSigningPrivateKey: signingKey,
        manifest
      });
      return Promise.resolve({
        manifest,
        package: pkg,
        sourceClosureHash: manifest.sourceClosureHash,
        sourceManifestHash: pkg.header.sourceManifestHash,
        sourceFingerprint: manifest.sourceFingerprint,
        logicalMemoryId: manifest.logicalMemoryId,
        deletionFloorToken: manifest.deletionFloorToken
      });
    }
  };
};

const configuredSecretResolver = (
  environment: NodeJS.ProcessEnv,
  dependencies: { resolveHeadlessSecret?: PdsSecretResolver }
): PdsSecretResolver | null => {
  // Each read launches the provider process, so never poll it unless
  // Personal Device Sync is enabled.
  if (!resolvePersonalDeviceSyncEnabled(environment)) return null;
  const provider = environment.PDS_SECRET_PROVIDER?.trim();
  if (provider !== "headless") return null;
  return (
    dependencies.resolveHeadlessSecret ??
    ((reference: string) => resolveHeadlessSecret(reference, environment))
  );
};

/**
 * How long a readiness answer stays valid. Readiness backs the Personal Device
 * Sync capability on every /v1/capabilities request, and each fresh lookup
 * runs the secret provider command synchronously. A local runtime wake after
 * pairing invalidates it; otherwise the capability flag can lag a secret
 * change by at most this long.
 */
export const PDS_RELOADABLE_READINESS_TTL_MS = 15_000;

export const createReloadablePdsSecureKeyProviderFromEnvironment = (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: {
    resolveHeadlessSecret?: PdsSecretResolver;
    now?: () => number;
  } = {}
): PdsSecureKeyProvider | null => {
  const reference = environment.PDS_RUNTIME_SECRET_REF?.trim();
  const resolver = configuredSecretResolver(environment, dependencies);
  if (!reference || /[\r\n\0]/.test(reference) || !resolver) return null;
  const now = dependencies.now ?? Date.now;

  const readSecret = async (): Promise<PdsRuntimeSecret | null> => {
    const value = await resolver(reference);
    const secret = value ? parseRuntimeSecret(value) : null;
    if (!secret) return null;
    try {
      runtimeFor(secret);
      return secret;
    } catch {
      return null;
    }
  };

  // Concurrent callers share one provider lookup. Every completed lookup
  // refreshes the readiness answer, unless the secret changed since it began.
  let readiness: { ready: boolean; at: number } | null = null;
  let lookup: Promise<PdsRuntimeSecret | null> | null = null;
  let generation = 0;
  const resolveSecret = (): Promise<PdsRuntimeSecret | null> => {
    if (lookup) return lookup;
    const started = generation;
    const current: Promise<PdsRuntimeSecret | null> = readSecret()
      .then((secret) => {
        if (started === generation)
          readiness = { ready: secret !== null, at: now() };
        return secret;
      })
      .finally(() => {
        if (lookup === current) lookup = null;
      });
    lookup = current;
    return current;
  };

  return {
    invalidate() {
      generation += 1;
      readiness = null;
      lookup = null;
    },
    async isReady() {
      if (readiness && now() - readiness.at < PDS_RELOADABLE_READINESS_TTL_MS)
        return readiness.ready;
      return (await resolveSecret()) !== null;
    },
    async getSourceContext(input) {
      const secret = await resolveSecret();
      return secret &&
        input.userId === secret.userId &&
        input.groupId === secret.groupId
        ? sourceContext(secret)
        : null;
    }
  };
};

export const createPdsSecureRuntimeFromEnvironment = async (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: {
    resolveHeadlessSecret?: PdsSecretResolver;
  } = {}
): Promise<{
  authoritySigner: PdsAuthoritySigner | null;
  secureKeyProvider: PdsSecureKeyProvider | null;
}> => {
  const resolver = configuredSecretResolver(environment, dependencies);
  if (!resolver) return { authoritySigner: null, secureKeyProvider: null };

  const authorityReference = environment.PDS_AUTHORITY_SECRET_REF?.trim();
  const runtimeReference = environment.PDS_RUNTIME_SECRET_REF?.trim();
  const [authorityValue, runtimeValue] = await Promise.all([
    authorityReference && !/[\r\n\0]/.test(authorityReference)
      ? resolver(authorityReference)
      : null,
    runtimeReference && !/[\r\n\0]/.test(runtimeReference)
      ? resolver(runtimeReference)
      : null
  ]);
  const authoritySigner = authorityValue
    ? parseAuthoritySecret(authorityValue)
    : null;
  const secret = runtimeValue ? parseRuntimeSecret(runtimeValue) : null;
  if (secret) {
    try {
      runtimeFor(secret);
    } catch {
      return { authoritySigner, secureKeyProvider: null };
    }
  }
  return {
    authoritySigner,
    secureKeyProvider: secret
      ? {
          getSourceContext(input) {
            return Promise.resolve(
              input.userId === secret.userId && input.groupId === secret.groupId
                ? sourceContext(secret)
                : null
            );
          }
        }
      : null
  };
};

const pdsAuthorityStartupAttempts = 5;
const pdsAuthorityStartupRetryDelayMs = 100;

/**
 * A configured authority is a hard API startup dependency. The Desktop secret
 * bridge can become reachable just after the child process starts, so tolerate
 * that bounded handoff but never leave the API running with PDS half-enabled.
 *
 * When no Authority key is found after that handoff window, this is either a
 * genuinely fresh installation (safe to mint a key) or an installation whose
 * Authority secret was lost in a storage-backend change (Electron safeStorage,
 * keytar, WSL/DPAPI, or the current application-managed store) without its
 * Personal Device Group being migrated. Minting a replacement key in the
 * latter case would silently orphan that group. `hasAnyPersonalDeviceGroup` is
 * a backend-agnostic signal for that: local-personal deployments are
 * single-tenant, so any existing group row means this is not a fresh install,
 * regardless of where the old Authority secret lived.
 */
export const createPdsSecureRuntimeForApiStartup = async (
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: {
    resolveHeadlessSecret?: PdsSecretResolver;
    putHeadlessSecret?: (
      reference: string,
      value: string,
      environment: NodeJS.ProcessEnv
    ) => boolean;
    hasAnyPersonalDeviceGroup?: () => Promise<boolean>;
    attempts?: number;
    retryDelayMs?: number;
    sleep?: (delayMs: number) => Promise<void>;
  } = {}
): Promise<{
  authoritySigner: PdsAuthoritySigner | null;
  secureKeyProvider: PdsSecureKeyProvider | null;
}> => {
  if (!resolvePersonalDeviceSyncEnabled(environment)) {
    return { authoritySigner: null, secureKeyProvider: null };
  }
  const authorityReference = environment.PDS_AUTHORITY_SECRET_REF?.trim();
  if (!authorityReference) {
    return await createPdsSecureRuntimeFromEnvironment(
      environment,
      dependencies
    );
  }
  if (
    /[\r\n\0]/.test(authorityReference) ||
    !configuredSecretResolver(environment, dependencies)
  ) {
    throw new Error(
      "Configured Personal Device Sync authority provider is invalid."
    );
  }

  const attempts = Math.max(
    1,
    Math.min(
      dependencies.attempts ?? pdsAuthorityStartupAttempts,
      pdsAuthorityStartupAttempts
    )
  );
  const retryDelayMs = Math.max(
    0,
    Math.min(
      dependencies.retryDelayMs ?? pdsAuthorityStartupRetryDelayMs,
      1_000
    )
  );
  const sleep =
    dependencies.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolvePromise) =>
        setTimeout(resolvePromise, delayMs)
      ));

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const runtime = await createPdsSecureRuntimeFromEnvironment(
      environment,
      dependencies
    );
    if (runtime.authoritySigner) return runtime;
    if (attempt < attempts) await sleep(retryDelayMs);
  }

  if (dependencies.hasAnyPersonalDeviceGroup) {
    if (await dependencies.hasAnyPersonalDeviceGroup()) {
      throw new Error(
        "Detected an existing Personal Device Group with no matching " +
          "Authority key in the current secret store. Refusing to create a " +
          "new Authority key automatically, since that would leave the " +
          "existing group unreachable. See " +
          "docs/configuration.md#personal-device-request-startup for the " +
          "explicit reset path."
      );
    }
    const putSecret = dependencies.putHeadlessSecret ?? putHeadlessSecret;
    if (!putSecret(authorityReference, mintAuthoritySecret(), environment)) {
      throw new Error("Could not persist a newly generated PDS Authority key.");
    }
    const minted = await createPdsSecureRuntimeFromEnvironment(
      environment,
      dependencies
    );
    if (minted.authoritySigner) return minted;
  }

  throw new Error(
    "Configured Personal Device Sync authority could not be loaded."
  );
};
