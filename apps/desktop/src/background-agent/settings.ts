import type { BackgroundAgentLaunchState } from "./launch-service.js";

export function agentSettingsChoices(
  status: Exclude<BackgroundAgentLaunchState["status"], "unsupported">
): string[] {
  if (status === "enabled") return ["Reconcile", "Disable", "Cancel"];
  if (status === "requires-approval") return ["Disable", "Cancel"];
  return ["Enable", "Cancel"];
}
