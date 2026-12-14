export interface RuntimeSettingsSnapshot {
  revision: string;
  runtimeEpoch: string;
  runtimeState: "running" | "starting" | "stopped" | "unavailable";
  readOnlyReason: string | null;
}
export interface SettingsOperation {
  id: string;
  state: "running" | "complete" | "failed" | "interrupted";
  message: string;
}
export interface DesktopSettingsState<S> {
  snapshot: S | null;
  operation: SettingsOperation | null;
}
export interface DesktopSettingsApi<S, C> {
  inspect: () => Promise<DesktopSettingsState<S>>;
  apply: (choice: C) => Promise<DesktopSettingsState<S>>;
}
/**
 * A settings change refused before anything was written, so the saved
 * configuration is unchanged and stopped services can safely restart.
 */
export class SettingsChoiceRejectedError extends Error {
  readonly rejected = true;
  constructor(message: string) {
    super(message);
    this.name = "SettingsChoiceRejectedError";
  }
}
/** Also recognizes a rejection relayed across the Desktop supervisor RPC. */
export const isSettingsChoiceRejection = (error: unknown): boolean =>
  error instanceof Error && (error as { rejected?: unknown }).rejected === true;
