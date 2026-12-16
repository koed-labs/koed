export type ReasoningEffort =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface ModelProfile {
  harness: "codex" | "claude" | "pi";
  model: string;
  reasoning?: ReasoningEffort;
}

export interface BenchmarkSelection {
  suite: string;
  mode?: string;
  profiles?: string[];
  cases?: string[];
  repeats?: number;
  estimated_cost_usd_per_job?: number;
  config?: string;
  auth_roles?: {
    coding: string;
    helpers?: string;
    coding_max_concurrent_readers?: number;
  };
  options?: Record<string, string | number | boolean | string[]>;
}

export interface BenchmarkConfig {
  schema_version: 1;
  execution?:
    | { kind: "host-diagnostic" }
    | {
        kind: "docker";
        runtime_manifest: string;
        auth_grants: Partial<Record<"codex" | "claude", string[]>>;
        service_profile?: string;
      };
  task_hardware?: TaskHardwarePolicy;
  subscription_quota?: { reserve_percent: number };
  output_directory: string;
  limits: {
    max_tasks: number;
    max_total_model_sessions: number;
    max_sessions_per_harness?: Partial<Record<ModelProfile["harness"], number>>;
    max_estimated_cost_usd?: number;
  };
  profiles: Record<string, ModelProfile>;
  benchmarks: BenchmarkSelection[];
}

export interface BenchmarkCommand {
  executable: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export interface BenchmarkJob {
  id: string;
  suite: string;
  /** Explicit suite protocol identity, independent of model and guidance strata. */
  method_version?: string;
  mode: string;
  case_id?: string;
  repeat: number;
  profile_name?: string;
  profile?: ModelProfile;
  auth_roles?: {
    coding: string;
    helpers?: string;
    coding_max_concurrent_readers?: number;
  };
  command: BenchmarkCommand;
  execution?: {
    kind: "docker" | "harbor-controller";
    runtime: ContainerRuntimeManifest;
    runtime_manifest_sha256: string;
    auth_grants: Partial<Record<"codex" | "claude", string[]>>;
    service_profile?: ContainerServiceProfile;
    service_profile_sha256?: string;
    inputs?: { host_path: string; container_path: string; sha256: string }[];
  };
  paid: boolean;
  /** Upper bound reserved for the whole subprocess, including nested helpers. */
  model_sessions: number;
  sessions_by_harness?: Partial<Record<ModelProfile["harness"], number>>;
  /** Private native configuration snapshots, materialized under the job directory. */
  files?: Record<string, string>;
  /** Time allowed for owned subprocess cleanup after cancellation. */
  termination_grace_ms?: number;
  exclusive_resources: string[];
  estimated_cost_usd?: number;
  evidence: string;
  task_cohort?: Readonly<TaskHardwareCohort>;
}

export interface BenchmarkPlan {
  schema_version: 1;
  id: string;
  created_at: string;
  repository_commit: string;
  source_fingerprint?: string;
  execution_fingerprint?: string;
  inputs?: { path: string; sha256: string }[];
  config: BenchmarkConfig;
  jobs: BenchmarkJob[];
  warnings: string[];
}

export type JobStatus =
  | "queued"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled";

export interface JobObservation {
  job_id: string;
  suite: string;
  status: JobStatus;
  started_at?: string;
  ended_at?: string;
  exit_code?: number | null;
  reason?: string;
  cleanup_required?: boolean;
  subscription_quota?: import("./subscription-quota.js").SubscriptionQuotaSignal[];
  native_resume_directory?: string;
  execution?: {
    kind: "docker";
    container_id: string;
    image_id: string;
    clean_policy: "koed-clean-container-v1";
    cleanup_confirmed: true;
  };
  metrics?: Record<string, number | null>;
  progress?: {
    phase: string;
    completed: number;
    total: number;
    active_sessions?: number;
  };
  metric_provenance?: Record<
    string,
    {
      source_file: string;
      json_paths: string[];
      normalization: string;
    }
  >;
}

export interface BenchmarkEvent {
  type: "snapshot" | "job" | "finished";
  timestamp: string;
  plan_id: string;
  observations: JobObservation[];
}

export interface SuiteCapability {
  id: string;
  description: string;
  modes: string[];
  evidence: string;
  harnesses: ModelProfile["harness"][];
  limitations: string[];
  case_ids?: string[];
}
import type { TaskHardwarePolicy } from "../experience-replay/core/config.js";
import type { TaskHardwareCohort } from "../experience-replay/core/hardware.js";
import type { ContainerRuntimeManifest } from "./runtime-manifest.js";
import type { ContainerServiceProfile } from "./container-services.js";
