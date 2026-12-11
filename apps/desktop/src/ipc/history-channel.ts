import type { DesktopHistoryApi } from "@koed-labs/server";
export const historyChannel = "koed:history";

export interface HistoryConfirmation {
  expectedRevision: string;
  expectedRuntimeEpoch: string;
}
export interface DesktopHistoryBridge extends DesktopHistoryApi {
  confirm: (choice: HistoryConfirmation) => Promise<void>;
}
