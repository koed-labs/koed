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
