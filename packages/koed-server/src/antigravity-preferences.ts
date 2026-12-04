import {
  grantAiClientConnection,
  readAiClientConnections,
  revokeAntigravityHistoricalImportConsent
} from "@koed-labs/shared/ai-client-connections";
import {
  checkAntigravityIntegration,
  checkAntigravityProductIntegration,
  configureAntigravityMemoryProfile
} from "./antigravity-integration.js";

export type AntigravityPreferenceAction =
  | "enable-antigravity-history"
  | "disable-antigravity-history"
  | "enable-antigravity-memory-profile"
  | "disable-antigravity-memory-profile";

export const changeAntigravityPreference = (
  koedHome: string,
  action: AntigravityPreferenceAction,
  environment: NodeJS.ProcessEnv = process.env
) => {
  const id = "antigravity";
  if (action === "disable-antigravity-history") {
    revokeAntigravityHistoricalImportConsent(koedHome, id);
    const legacyAppConsent =
      readAiClientConnections(koedHome)?.clients["antigravity-app"];
    if (legacyAppConsent?.historicalImport)
      revokeAntigravityHistoricalImportConsent(koedHome, "antigravity-app");
    return { ok: true, historyAuthorized: false };
  }
  if (action === "disable-antigravity-memory-profile") {
    configureAntigravityMemoryProfile(koedHome, false);
    return { ok: true, privateMemoryProfileSelected: false };
  }

  const connection = readAiClientConnections(koedHome)?.clients[id];
  if (!connection?.connected)
    throw new Error(
      "Connect or repair Antigravity before changing this setting."
    );

  if (action === "enable-antigravity-memory-profile") {
    if (!checkAntigravityIntegration(koedHome, "cli", environment).ok)
      throw new Error(
        "Install the Antigravity command-line component before using an Antigravity Memory Model."
      );
    const profile = configureAntigravityMemoryProfile(koedHome, true);
    if (
      readAiClientConnections(koedHome)?.clients.antigravity?.connected !== true
    ) {
      configureAntigravityMemoryProfile(koedHome, false);
      throw new Error(
        "Antigravity was disconnected while selecting the profile."
      );
    }
    return {
      ok: true,
      privateMemoryProfileSelected: true,
      loginCommand: profile?.loginCommand
    };
  }

  if (!connection.antigravityUnified)
    throw new Error(
      "Reconnect Antigravity before authorizing Historical Import."
    );
  const integration = checkAntigravityProductIntegration(koedHome, environment);
  if (!integration.ok) throw new Error(integration.error);
  if (
    !grantAiClientConnection(koedHome, id, connection.revision, undefined, {
      historicalImport: true
    })
  )
    throw new Error(
      "Antigravity changed while authorizing Historical Import. Try again."
    );
  return { ok: true, historyAuthorized: true };
};
