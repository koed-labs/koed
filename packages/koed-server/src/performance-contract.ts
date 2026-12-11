import type {
  RuntimeSettingsSnapshot,
  DesktopSettingsState,
  DesktopSettingsApi,
  SettingsOperation
} from "./runtime-settings-contract.js";
export {
  SettingsChoiceRejectedError as PerformanceChoiceRejectedError,
  isSettingsChoiceRejection as isPerformanceChoiceRejection
} from "./runtime-settings-contract.js";
export type PerformanceOperation = SettingsOperation;
import type {
  ResourceProfile,
  ResourceValues
} from "@koed-labs/shared/resource-profiles";

export {
  resourceProfileValues,
  type ResourceProfile,
  type ResourceValues
} from "@koed-labs/shared/resource-profiles";
export type ResourceOverrides = Partial<ResourceValues>;
export interface PerformancePreference {
  profile: ResourceProfile;
  overrides: ResourceOverrides;
}
export interface PerformanceSnapshot extends RuntimeSettingsSnapshot {
  cpuCount: number;
  preference: PerformancePreference;
  effective: ResourceValues;
  profileManaged: boolean;
  managed: Partial<Record<keyof ResourceValues, string>>;
  /** Environment values the components ignore, and the value they use instead. */
  invalid: Partial<Record<keyof ResourceValues, string>>;
}
export interface PerformanceChoice extends PerformancePreference {
  expectedRevision: string;
}
export type DesktopPerformanceState = DesktopSettingsState<PerformanceSnapshot>;
export type DesktopPerformanceApi = DesktopSettingsApi<
  PerformanceSnapshot,
  PerformanceChoice
>;
