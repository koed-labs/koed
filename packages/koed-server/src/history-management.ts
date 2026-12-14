import { existsSync, readFileSync } from "node:fs";
import { inspectHistoricalIngestion } from "./status.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  historicalImportEnabledByEnvironment,
  MAX_HISTORY_DAYS,
  parseHistoryPreference,
  type HistoryPreference
} from "@koed-labs/shared/historical-ingestion-progress";
import { writeHistoryPreference } from "./config.js";
import { pendingHistoryUpgrade } from "./history-upgrade.js";
import { withStoppedRuntime } from "./generation-lifecycle.js";
import {
  SettingsChoiceRejectedError,
  type DesktopSettingsApi,
  type RuntimeSettingsSnapshot
} from "./runtime-settings-contract.js";
import {
  createSettingsContext,
  createSettingsRpc,
  type SettingsOptions
} from "./runtime-settings.js";

export interface HistorySnapshot extends RuntimeSettingsSnapshot {
  // null inherits each coordinator's saved range, or all history on first use.
  lookbackDays: HistoryPreference | null;
  // Global operator switch, independent of the user’s saved range.
  enabled: boolean;
  managedBy?: "environment" | "external" | null;
  runtimePolicyMatches?: boolean;
  // Desktop deliberately skips the full service probe for verified stopped installs.
  stoppedProgress?: ReturnType<typeof inspectHistoricalIngestion>;
}
const historySaveSchema = z
  .object({
    lookbackDays: z.union([
      z.literal("all"),
      z.literal("none"),
      z.number().int().min(1).max(MAX_HISTORY_DAYS)
    ]),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict();
// Desktop checks the pre-stop epoch. The supervisor validates the saved
// revision again once Desktop has stopped the runtime.
export const historyChoiceSchema = historySaveSchema.extend({
  expectedRuntimeEpoch: z.string().min(1)
});
export type HistoryChoice = z.infer<typeof historyChoiceSchema>;
export type DesktopHistoryApi = DesktopSettingsApi<
  HistorySnapshot,
  HistoryChoice
>;

export function createHistoryManagement(options: SettingsOptions) {
  const { owner, read } = createSettingsContext(options, "history");
  async function inspect(): Promise<HistorySnapshot> {
    const {
      environment,
      config,
      lifecycle,
      readOnlyReason,
      externallyManaged
    } = await read();
    const override = parseHistoryPreference(
      environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS
    );
    const enabled = historicalImportEnabledByEnvironment(environment);
    const lookbackDays =
      override ??
      config.historicalImportLookbackDays ??
      pendingHistoryUpgrade(options.paths, config)?.lookbackDays ??
      null;
    const reason =
      readOnlyReason ??
      (!enabled
        ? "Automatic history import is disabled by the environment."
        : override !== undefined
          ? "The environment sets this range through MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS."
          : null);
    // Runtime epochs change during the intentional stop between inspect and save.
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          lookbackDays,
          reason,
          enabled,
          owner,
          config.runtimeMode
        ])
      )
      .digest("hex");
    return {
      revision,
      lookbackDays,
      enabled,
      readOnlyReason: reason,
      managedBy: externallyManaged
        ? "external"
        : !readOnlyReason && (!enabled || override !== undefined)
          ? "environment"
          : null,
      runtimeEpoch: lifecycle.epoch,
      runtimeState: lifecycle.state,
      runtimePolicyMatches: externallyManaged
        ? lifecycle.historyPolicy === null
        : lifecycle.historyPolicy?.lookbackDays === lookbackDays &&
          lifecycle.historyPolicy?.enabled === enabled,
      ...(lifecycle.state === "stopped"
        ? {
            stoppedProgress: inspectHistoricalIngestion(options.paths, {
              existsSync,
              readFileSync,
              now: () => new Date()
            })
          }
        : {})
    };
  }
  return {
    inspect,
    async save(input: unknown) {
      const choice = historySaveSchema.parse(input);
      return withStoppedRuntime(options.paths, owner, async () => {
        const current = await inspect();
        if (current.readOnlyReason)
          throw new SettingsChoiceRejectedError(current.readOnlyReason);
        if (current.revision !== choice.expectedRevision)
          throw new SettingsChoiceRejectedError(
            "History settings changed. Review the current range and try again."
          );
        writeHistoryPreference(options.paths, choice.lookbackDays);
        return inspect();
      });
    }
  };
}
export function createDesktopHistoryRpcHandler(options: {
  manager: ReturnType<typeof createHistoryManagement>;
  nonce: string;
  send: (value: Record<string, unknown>) => void;
}) {
  return createSettingsRpc("history", historySaveSchema, options);
}
