import {
  grantAiClientConnection,
  readAiClientConnections,
  revokeAntigravityHistoricalImportConsent
} from "@koed-labs/shared/ai-client-connections";
import {
  checkAntigravityIntegration,
  configureAntigravityMemoryProfile
} from "./antigravity-integration.js";

export type AntigravityPreferenceAction =
  | "enable-antigravity-history"
  | "disable-antigravity-history"
  | "enable-antigravity-memory-profile"
  | "disable-antigravity-memory-profile";

export const changeAntigravityPreference = (
  koedHome: string,
  action: AntigravityPreferenceAction
) => {
  if (action === "disable-antigravity-history") {
    revokeAntigravityHistoricalImportConsent(koedHome, "antigravity");
    return { ok: true, historyAuthorized: false };
  }
  if (action === "disable-antigravity-memory-profile") {
    configureAntigravityMemoryProfile(koedHome, false);
    return { ok: true, privateMemoryProfileSelected: false };
  }

  const connection = readAiClientConnections(koedHome)?.clients.antigravity;
  if (!connection?.connected || !checkAntigravityIntegration(koedHome).ok)
    throw new Error(
      "Connect or repair Antigravity CLI before changing this setting."
    );

  if (action === "enable-antigravity-memory-profile") {
    const profile = configureAntigravityMemoryProfile(koedHome, true);
    if (
      readAiClientConnections(koedHome)?.clients.antigravity?.connected !== true
    ) {
      configureAntigravityMemoryProfile(koedHome, false);
      throw new Error(
        "Antigravity CLI was disconnected while selecting the profile."
      );
    }
    return {
      ok: true,
      privateMemoryProfileSelected: true,
      loginCommand: profile?.loginCommand
    };
  }

  if (
    !grantAiClientConnection(
      koedHome,
      "antigravity",
      connection.revision,
      undefined,
      {
        historicalImport: true
      }
    )
  )
    throw new Error(
      "Antigravity CLI changed while authorizing Historical Import. Try again."
    );
  return { ok: true, historyAuthorized: true };
};
