import {
  readOrSealSourceFolderContext,
  resolveKoedServerPaths
} from "@koed-labs/server";
import { grokBuildSourceAdapters } from "@koed-labs/shared";
import {
  activeGrokBuildRegistration,
  grokBuildSignals
} from "./grok-build-signals.js";
import type { GrokBuildInstallation } from "./grok-build-transcript.js";
export { grokBuildItems } from "./grok-build-items.js";
export {
  parseGrokBuildTurn,
  grokBuildDigest,
  grokBuildTurnLimit
} from "./grok-build-transcript.js";

export function readGrokBuildCaller(
  home: string,
  installation: GrokBuildInstallation,
  externalSessionId: string,
  ownerId: string,
  claim = false
) {
  const registration = activeGrokBuildRegistration(home, installation);
  if (!registration) return null;
  const caller = grokBuildSignals(home, registration).caller(
    externalSessionId,
    ownerId,
    claim
  );
  if (!caller) return null;
  const context = readOrSealSourceFolderContext(
    resolveKoedServerPaths({ KOED_HOME: home }),
    {
      sourceKind: grokBuildSourceAdapters[installation].sourceKind,
      externalSessionId
    }
  );
  if (
    !context.original ||
    context.original.capturedPath !== caller.request.folder
  )
    return null;
  return {
    ...caller,
    folderObservation: context.original,
    repositoryIdentity: context.originalRepository ?? undefined
  };
}

// The API takes only an installation, native turn ID and optional bytes.
// All scope, timing and registration evidence comes from local state.
export function readGrokBuildEvidence(
  home: string,
  installation: GrokBuildInstallation,
  turnId: string,
  ownerId: string
) {
  const registration = activeGrokBuildRegistration(home, installation);
  if (!registration) return null;
  const turn = grokBuildSignals(home, registration)
    .completed()
    .find((row) => row.turnId === turnId && row.ownerId === ownerId);
  if (!turn) return null;
  const context = readOrSealSourceFolderContext(
    resolveKoedServerPaths({ KOED_HOME: home }),
    {
      sourceKind: grokBuildSourceAdapters[installation].sourceKind,
      externalSessionId: turn.externalSessionId
    }
  );
  if (context.original && context.original.capturedPath !== turn.folder)
    return null;
  return {
    turn,
    folderObservation: context.original ?? undefined,
    repositoryIdentity: context.originalRepository ?? undefined
  };
}

export {
  buildGrokBuildHistory,
  grokBuildHistoryGrant,
  discoverGrokBuildHistory,
  readGrokBuildHistory
} from "./grok-build-history.js";
export { unresolvedHistoricalRepositoryIdentity } from "./historical-repository-context.js";
