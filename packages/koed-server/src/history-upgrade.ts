import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AI_CLIENT_CONNECTION_IDS,
  aiClientConnectionsPath
} from "@koed-labs/shared/ai-client-connections";
import { AUTOMATIC_HISTORICAL_WINDOW_DAYS } from "@koed-labs/shared/historical-ingestion-progress";
import { writeHistoryPreference, type KoedServerConfig } from "./config.js";
import type { KoedServerPaths } from "./paths.js";

// A fresh profile can acquire all the same files after its first start. Record
// that we checked before starting services, without choosing a range for it.
const marker = (paths: KoedServerPaths) =>
  resolve(paths.configDir, "history-range-migration-v1");

// Only a missing file means no evidence. A permissions error must stop startup
// before an unreadable old profile can be classified as fresh.
const present = (file: string) =>
  statSync(file, { throwIfNoEntry: false }) !== undefined;

function previouslyUsed(paths: KoedServerPaths): boolean {
  const state = resolve(paths.koedHome, "state");
  if (
    present(aiClientConnectionsPath(paths.koedHome)) ||
    present(paths.localPortsPath) ||
    present(resolve(paths.postgresDataDir, "PG_VERSION")) ||
    AI_CLIENT_CONNECTION_IDS.some(
      (client) =>
        present(resolve(state, `${client}-historical-ingestion.json`)) ||
        present(resolve(state, `${client}-transcript-watcher.json`))
    )
  )
    return true;

  // Running doctor before setup can also leave a failed verification.
  if (!present(paths.lastVerificationPath)) return false;
  const verification = readFileSync(paths.lastVerificationPath, "utf8");
  try {
    const result: unknown = JSON.parse(verification);
    return (
      result !== null &&
      typeof result === "object" &&
      "ok" in result &&
      result.ok === true
    );
  } catch {
    return false;
  }
}

// Settings can preview the first start while the runtime is stopped.
export function pendingHistoryUpgrade(
  paths: KoedServerPaths,
  config: KoedServerConfig
) {
  if (config.runtimeMode === "external" || present(marker(paths))) return null;
  return {
    lookbackDays:
      config.historicalImportLookbackDays === undefined && previouslyUsed(paths)
        ? AUTOMATIC_HISTORICAL_WINDOW_DAYS
        : undefined
  };
}

// Called under the supervisor lock, before credentials, ports or services.
export function migrateHistoryRange(
  paths: KoedServerPaths,
  config: KoedServerConfig
) {
  const upgrade = pendingHistoryUpgrade(paths, config);
  if (!upgrade) return;
  if (upgrade.lookbackDays !== undefined)
    writeHistoryPreference(paths, upgrade.lookbackDays);
  writeFileSync(marker(paths), "", { flag: "wx", mode: 0o600 });
}
