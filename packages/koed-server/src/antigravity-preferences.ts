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
  | "enable-antigravity-app-history"
  | "disable-antigravity-app-history"
  | "enable-antigravity-memory-profile"
  | "disable-antigravity-memory-profile";

export const changeAntigravityPreference = (
  koedHome: string,
  action: AntigravityPreferenceAction
) => {
  const app = action.endsWith("-app-history");
  const id = app ? "antigravity-app" : "antigravity";
  const label = app ? "Antigravity App" : "Antigravity CLI";
  if (
    action === "disable-antigravity-history" ||
    action === "disable-antigravity-app-history"
  ) {
    revokeAntigravityHistoricalImportConsent(koedHome, id);
    return { ok: true, historyAuthorized: false };
  }
  if (action === "disable-antigravity-memory-profile") {
    configureAntigravityMemoryProfile(koedHome, false);
    return { ok: true, privateMemoryProfileSelected: false };
  }

  const connection = readAiClientConnections(koedHome)?.clients[id];
  if (
    !connection?.connected ||
    !checkAntigravityIntegration(koedHome, app ? "app" : "cli").ok
  )
    throw new Error(`Connect or repair ${label} before changing this setting.`);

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
    !grantAiClientConnection(koedHome, id, connection.revision, undefined, {
      historicalImport: true
    })
  )
    throw new Error(
      `${label} changed while authorizing Historical Import. Try again.`
    );
  return { ok: true, historyAuthorized: true };
};
