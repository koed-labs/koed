export {
  defaultKoedServerConfig,
  resolveKoedServerConfig,
  writeKoedServerConfig
} from "./config.js";
export type {
  AccelerationChoice,
  AccelerationCudaPackage,
  AccelerationHardware,
  AccelerationInstallProgress,
  AccelerationInstallResult,
  AccelerationOperation,
  AccelerationPreference,
  AccelerationSnapshot,
  DesktopAccelerationApi,
  DesktopAccelerationState,
  EmbeddingBackend
} from "./acceleration-contract.js";
export type {
  SwitchTarget,
  SwitchConsent,
  SwitchPreview
} from "./embedding-switch.js";
export { createAccelerationInspector } from "./acceleration-inspection.js";
export { createAccelerationManagement } from "./acceleration-management.js";
export {
  collectKoedServerDoctor,
  collectKoedServerStartupStatus,
  collectKoedServerStatus
} from "./status.js";
export {
  connectSupervisor,
  DesktopSupervisorStartupError,
  desktopSupervisorManagementTimeoutMs,
  desktopSupervisorStartupTimeoutMs,
  type PrivateSupervisorSession
} from "./desktop-supervisor-client.js";
export { restartKoedServer } from "./restart.js";
export {
  getMacDesktopRuntimeUpdateGate,
  DesktopUpdateRecoveryError,
  type DesktopUpdateResume,
  type DesktopUpdateReservation
} from "./desktop-runtime-update.js";
export {
  readDesktopRunIntent,
  saveDesktopRunIntent,
  withDesktopDaemonActivationLock,
  type DesktopRunIntent
} from "./desktop-daemon.js";
export { removeCodexIntegration, setupCore, setupCodex } from "./setup.js";
export { removePi, setupPi } from "./pi-setup.js";
export {
  antigravityMemoryFileTokenStorage,
  checkAntigravityIntegration,
  assertAntigravityMemoryProfile,
  configureAntigravityMemoryProfile,
  discoverConnectedAntigravityInstallations,
  readAntigravityMemoryProfileHome,
  readAntigravityCaptureRegistration,
  removeAntigravity,
  setupAntigravity,
  setupAntigravityProduct
} from "./antigravity-integration.js";
export { removeClaude, setupClaude } from "./claude-setup.js";
export { withFileLock } from "./file-lock.js";
export {
  changeAntigravityPreference,
  type AntigravityPreferenceAction
} from "./antigravity-preferences.js";
export { startKoedServer } from "./start.js";
export { stopKoedServer } from "./stop.js";
export { runPersonalSyncCommand } from "./personal-sync.js";
export {
  collectLocalEmbeddingRuntimeStatus,
  localEmbeddingRuntimeAvailable,
  resolveBundledEmbeddingMode,
  resolveLocalEmbeddingRuntimePaths,
  startLocalEmbeddingRuntime
} from "./local-embedding-runtime.js";
export {
  collectLocalModelStatus,
  installLocalModel,
  resolveLocalModelManifest
} from "./local-models-runtime.js";
export {
  collectLocalPostgresRuntimeStatus,
  localPostgresRuntimeAvailable,
  resolveBundledPostgresMode,
  resolveLocalPostgresRuntimePaths,
  startLocalPostgresRuntime,
  stopLocalPostgresRuntime
} from "./local-postgres-runtime.js";
export {
  collectHomebrewRuntimeStatus,
  installHomebrewRuntime
} from "./runtime-homebrew.js";
export {
  collectPackagedRuntimeStatus,
  installPackagedRuntime,
  sha256PackagedRuntimeFiles
} from "./runtime-packaged.js";
export {
  activateServerPackage,
  cleanupServerPackages,
  collectServerPackageStatus,
  installServerPackage,
  sha256File as sha256ServerPackageFile,
  validateServerPackageRoot
} from "./package-runtime.js";
export {
  collectUpstreamRegistryStatus,
  getActiveUpstreamBackend,
  listUpstreamBackends,
  refreshUpstreamBackendCapabilities,
  registerUpstreamBackend,
  removeUpstreamBackend,
  setActiveUpstreamBackend
} from "./upstream-registry.js";
export {
  DESKTOP_COLLABORATION_BROKER_COMMAND_TIMEOUT_MS,
  DESKTOP_COLLABORATION_BROKER_HANDSHAKE_TIMEOUT_MS,
  DESKTOP_COLLABORATION_BROKER_LONG_POLL_COMMAND_TIMEOUT_MS,
  DESKTOP_COLLABORATION_BROKER_MAX_MESSAGE_BYTES,
  DESKTOP_COLLABORATION_BROKER_PROTOCOL_VERSION,
  DESKTOP_COLLABORATION_BROKER_SHUTDOWN_TIMEOUT_MS,
  desktopCollaborationBrokerChildMessageSchema,
  desktopCollaborationBrokerChildErrorCodeSchema,
  desktopCollaborationBrokerParentMessageSchema,
  measureDesktopCollaborationBrokerMessageBytes
} from "./desktop-collaboration-broker-contract.js";
export {
  createDesktopCollaborationBroker,
  runDesktopCollaborationBrokerProcess
} from "./desktop-collaboration-broker.js";
export { resolveKoedHome, resolveKoedServerPaths } from "./paths.js";
export { resolveProcessIdentity } from "./supervisor-lock.js";
export {
  observeRuntimeLifecycle,
  type RuntimeLifecycleObservation
} from "./runtime-lifecycle.js";
export type { KoedServerPaths } from "./paths.js";
export {
  discoverProjectMetadata,
  historicalFolderRepositoryIdentity,
  setProjectAssociationLookup,
  refreshProjectAssociations,
  setProjectRepositoryAnchor,
  readProjectCheckoutSnapshot,
  readCurrentProjectCheckoutIdentity,
  listProjectMetadata,
  listNamedProjects,
  createNamedProject,
  type NamedProject
} from "./project-metadata.js";
export { loadRepoEnv } from "./env-file.js";
export {
  deviceIdentityLockTarget,
  ensureDeviceIdentity,
  rotateDeviceIdentity
} from "./device-identity.js";
export type {
  KoedDependencyMode,
  HardwareAccelerationPreference,
  KoedServerConfig,
  KoedServerRuntimeMode
} from "./config.js";
export type {
  LocalEmbeddingRuntimePaths,
  LocalEmbeddingRuntimeStartResult,
  LocalEmbeddingRuntimeStatus
} from "./local-embedding-runtime.js";
export type {
  LocalPostgresRuntimePaths,
  LocalPostgresRuntimeStartResult,
  LocalPostgresRuntimeStatus,
  LocalPostgresRuntimeStopResult
} from "./local-postgres-runtime.js";
export type {
  LocalModelInstallProgress,
  LocalModelInstallResult,
  LocalModelKind,
  LocalModelManifest,
  LocalModelState,
  LocalModelStatus
} from "./local-models-runtime.js";
export type {
  HomebrewRuntimeInstallResult,
  HomebrewRuntimeStatus,
  RuntimeInstallState,
  RuntimePackageStatus,
  RuntimeProvider
} from "./runtime-homebrew.js";
export type {
  PackagedRuntimeAssetManifest,
  PackagedRuntimeAssetManifestEntry,
  PackagedRuntimeAssetStatus,
  PackagedRuntimeInstallResult,
  PackagedRuntimeStatus
} from "./runtime-packaged.js";
export type {
  InstalledServerPackage,
  KoedServerPackageManifest,
  PackageRootValidation,
  ServerPackageActivateResult,
  ServerPackageCleanupResult,
  ServerPackageInstallOptions,
  ServerPackageInstallResult,
  ServerPackageState,
  ServerPackageStatus
} from "./package-runtime.js";
export type {
  DesktopCollaborationBrokerChildMessage,
  DesktopCollaborationBrokerParentMessage
} from "./desktop-collaboration-broker-contract.js";
export type {
  UpstreamBackendRecord,
  UpstreamBackendRegistry,
  UpstreamBackendSummary,
  UpstreamCapabilityCache,
  UpstreamCapabilityState,
  UpstreamDeploymentProfile,
  UpstreamFailureCategory,
  UpstreamRegistryResult,
  UpstreamRoutePolicy
} from "./upstream-registry.js";
export type {
  DeviceIdentityDependencies,
  DeviceIdentityResult
} from "./device-identity.js";
export type {
  KoedServerComponentState,
  KoedServerComponentStatus,
  KoedServerDoctorCheck,
  KoedServerDoctorResult,
  KoedServerRuntimeState,
  KoedServerStartupStatus,
  KoedServerStatus
} from "./types.js";

export {
  deviceRequestCommand,
  exchangeDeviceRequest,
  parseDeviceRequestLink
} from "./personal-device-request.js";
export type { DeviceRequestView } from "./personal-device-request.js";

export { createGitProjectProbe, probeGitProject } from "./git-project-probe.js";
export type {
  GitProjectProbeInput,
  GitProjectProbeResult,
  GitProjectProbeDeps
} from "./git-project-probe.js";

export { resolveRepositoryIdentity } from "./repository-identity.js";
export {
  observeCaptureFolder,
  pinSourceFolderObservation,
  readOrSealSourceFolderContext,
  readSourceFolderObservation,
  readCurrentSourceFolderObservation,
  readSourceRepositoryIdentity
} from "./folder-context.js";
export {
  scoreFolderCreation,
  scoreFolderHint,
  scoreRepositoryAnchor,
  scoreWorktreeParentHint
} from "./folder-hint-confidence.js";
export type {
  FolderCreationResult,
  FolderHintInput,
  FolderHintResult,
  FolderWorktreeResult,
  RepositoryAnchorResult
} from "./folder-hint-confidence.js";
export {
  gatherFolderHintInput,
  hintForConversation,
  hintsForConversation
} from "./folder-hint-evidence.js";
export { createClientWorktreeLookup } from "./client-worktree-source.js";
export type { ClientWorktreeLookup } from "./client-worktree-source.js";
export type {
  FolderHintCandidate,
  FolderHintConversation
} from "./folder-hint-evidence.js";

export {
  listPendingRepositoryChanges,
  acknowledgeRepositoryChange
} from "./project-metadata.js";

export * from "./runtime-settings-contract.js";
export * from "./performance-contract.js";
export * from "./history-management.js";
export { performanceChoiceSchema } from "./performance-schema.js";
export { createPerformanceManagement } from "./performance-management.js";

export { resolveGrokBuildExecutable } from "./grok-build-platform.js";
export type { GrokBuildReport } from "./grok-build-product.js";
export { readGrokBuildRegistration } from "./grok-build-integration.js";
