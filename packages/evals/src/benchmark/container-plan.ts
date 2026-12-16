import path from "node:path";
import { hashValue } from "./provenance.js";
import type {
  BenchmarkCommand,
  BenchmarkJob,
  BenchmarkSelection
} from "./types.js";
import type { ContainerRuntimeManifest } from "./runtime-manifest.js";
import type { ContainerServiceProfile } from "./container-services.js";

const admitted = new Set([
  "tool-choice",
  "async-recall",
  "lcm-summary-generation",
  "retrieval-success",
  "general-memory"
]);
const binaryFlags = new Map([
  ["--codex", "codex"],
  ["--judge-codex", "codex"],
  ["--claude", "claude"]
] as const);
const inputFlags = new Set([
  "--input",
  "--score",
  "--trace",
  "--agents-guidance"
]);

export function containerCommand(
  job: BenchmarkJob,
  root: string
): BenchmarkCommand {
  if (job.execution?.kind !== "docker")
    throw new Error("Container job metadata is required");
  if (job.command.executable !== "node" || job.command.cwd !== root)
    throw new Error(
      "Container execution requires a repository-owned native Node adapter"
    );
  const script = job.command.args[0];
  const relative = script && path.relative(root, script);
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    !relative.startsWith("packages/evals/dist/")
  )
    throw new Error("Container adapter must be in the pinned runtime image");
  const args = job.command.args.map((argument, index) => {
    if (index === 0)
      return `/opt/koed/evals/dist/${relative.slice("packages/evals/dist/".length).split(path.sep).join("/")}`;
    if (argument.includes("__BENCHMARK_JOB_DIRECTORY__"))
      return argument.replaceAll("__BENCHMARK_JOB_DIRECTORY__", "/results");
    const binary = binaryFlags.get(
      job.command.args[index - 1] as "--codex" | "--judge-codex" | "--claude"
    );
    if (binary) {
      if (argument !== job.execution!.runtime.binaries[binary].path)
        throw new Error(
          `Container ${binary} path must match the pinned runtime manifest`
        );
      return argument;
    }
    if (inputFlags.has(job.command.args[index - 1] ?? "")) {
      const input = job.execution!.inputs?.find(
        (input) => input.host_path === argument
      );
      if (!input)
        throw new Error(
          "Unmapped host input path is not admitted into a container job"
        );
      return input.container_path;
    }
    if (path.isAbsolute(argument))
      throw new Error(
        "Unmapped host input path is not admitted into a container job"
      );
    return argument;
  });
  return {
    executable: "/usr/local/bin/node",
    args,
    cwd: "/opt/koed/evals",
    ...(job.command.env ? { env: job.command.env } : {})
  };
}

export function attachContainerExecution(
  job: BenchmarkJob,
  context: {
    root: string;
    runtime: ContainerRuntimeManifest;
    runtimeHash: string;
    authGrants: Partial<Record<"codex" | "claude", string[]>>;
    serviceProfile?: ContainerServiceProfile;
    serviceHash?: string;
    selection: BenchmarkSelection;
    inputs?: { path: string; sha256: string }[];
  }
): BenchmarkJob {
  if (job.auth_roles && job.suite !== "experience-replay")
    throw new Error("Explicit auth roles require a Harbor controller");
  if (job.suite === "experience-replay") {
    const config = JSON.parse(job.files?.["native-config.json"] ?? "null") as {
      coding_agent?: { harness?: "codex" | "claude" };
    } | null;
    if (!config)
      throw new Error(
        "Harbor controller requires its private native configuration snapshot"
      );
    const harness = config.coding_agent?.harness ?? "codex";
    const roles = job.auth_roles;
    const readers = roles?.coding_max_concurrent_readers;
    if (
      readers !== undefined &&
      (harness !== "claude" ||
        !Number.isInteger(readers) ||
        readers < 2 ||
        readers > 4)
    )
      throw new Error(
        "Shared coding readers require Claude and a bound from 2 to 4"
      );
    const codingId = roles?.coding ?? context.authGrants[harness]?.[0];
    if (!codingId)
      throw new Error(`Missing explicit container auth grant for ${harness}`);
    const cold = job.command.args.includes("--cold-baseline");
    const product = !cold && !job.command.args.includes("--oracle-qualify");
    const helperId = roles
      ? roles.helpers
      : context.authGrants.codex?.[harness === "codex" ? 1 : 0];
    if (!context.authGrants[harness]?.includes(codingId))
      throw new Error("Coding auth role must name a grant in its harness pool");
    if (helperId && !context.authGrants.codex?.includes(helperId))
      throw new Error("Helper auth role must name a grant in the Codex pool");
    if (helperId === codingId)
      throw new Error(
        "Coding and helper auth roles must use distinct grant IDs"
      );
    if (roles && product && !helperId)
      throw new Error("Product replay auth roles require a helper grant");
    const profile = {
      schema_version: "koed-experience-replay-container-profile-v1",
      runtime: context.runtime,
      auth_grants: {
        coding: {
          harness,
          id: codingId,
          ...(readers !== undefined ? { max_concurrent_readers: readers } : {})
        },
        ...(!cold && helperId
          ? { helpers: { harness: "codex", id: helperId } }
          : {})
      },
      ...(!cold && context.serviceProfile
        ? { service_profile: context.serviceProfile }
        : {})
    };
    const execution = {
      kind: "harbor-controller" as const,
      runtime: context.runtime,
      runtime_manifest_sha256: context.runtimeHash,
      auth_grants: context.authGrants,
      ...(context.serviceProfile
        ? {
            service_profile: context.serviceProfile,
            service_profile_sha256: context.serviceHash
          }
        : {})
    };
    return {
      ...job,
      exclusive_resources: [
        ...job.exclusive_resources,
        ...[
          ...(readers === undefined ? [codingId] : []),
          ...(product && helperId ? [helperId] : [])
        ].map((id) => `benchmark-auth-grant:${id}`)
      ],
      execution,
      id: `${job.id}-${hashValue({ execution, profile }).slice(0, 12)}`,
      files: {
        ...job.files,
        "container-profile.json": JSON.stringify(profile)
      },
      command: {
        ...job.command,
        args: [
          ...job.command.args,
          "--container-profile",
          "__BENCHMARK_JOB_DIRECTORY__/container-profile.json"
        ]
      }
    };
  }
  if (!admitted.has(job.suite) || job.files)
    throw new Error(
      `Container execution is not yet admitted for ${job.suite}/${job.mode}`
    );
  if (job.profile?.harness === "pi")
    throw new Error("Pi is not present in the pinned container runtime");
  if (
    ["tool-choice", "async-recall"].includes(job.suite) &&
    job.mode === "live" &&
    !["tools-only", "koed-standard"].includes(
      String(context.selection.options?.guidance)
    )
  )
    throw new Error(
      "Clean behavior plans require explicit guidance: tools-only or koed-standard"
    );
  if (job.suite === "retrieval-success" && job.paid && !context.serviceProfile)
    throw new Error(
      "Container retrieval requires an explicit pinned service_profile"
    );
  if (
    ["database-url", "embedding-service-url", "embedding-service-token"].some(
      (flag) => job.command.args.includes(`--${flag}`)
    )
  )
    throw new Error(
      "Container service credentials/endpoints must be resolved from the owned service profile, not command arguments"
    );
  for (const [harness, sessions] of Object.entries(
    job.sessions_by_harness ?? {}
  ))
    if (
      sessions > 0 &&
      (harness === "pi" || !context.authGrants[harness as "codex" | "claude"])
    )
      throw new Error(`Missing explicit container auth grant for ${harness}`);
  const bindings = job.command.args.flatMap((argument, index) => {
    if (!inputFlags.has(job.command.args[index - 1] ?? "")) return [];
    const input = context.inputs?.find((input) => input.path === argument);
    if (!input)
      throw new Error(
        "Unmapped host input path is not admitted into a container job"
      );
    return [
      {
        host_path: input.path,
        container_path: `/inputs/${input.sha256}/${path.basename(input.path)}`,
        sha256: input.sha256
      }
    ];
  });
  const execution = {
    kind: "docker" as const,
    runtime: context.runtime,
    runtime_manifest_sha256: context.runtimeHash,
    auth_grants: context.authGrants,
    ...(bindings.length ? { inputs: bindings } : {}),
    ...(context.serviceProfile
      ? {
          service_profile: context.serviceProfile,
          service_profile_sha256: context.serviceHash
        }
      : {})
  };
  let command = job.command;
  if (job.suite === "retrieval-success" && job.paid && context.serviceProfile) {
    const index = command.args.indexOf("--embedding-provider");
    if (index >= 0 && command.args[index + 1] !== "service")
      throw new Error(
        "Container product retrieval requires the pinned service embedding provider"
      );
    if (index < 0)
      command = {
        ...command,
        args: [...command.args, "--embedding-provider", "service"]
      };
  }
  const result = {
    ...job,
    command,
    execution,
    id: `${job.id}-${hashValue({ execution, command }).slice(0, 12)}`
  };
  containerCommand(result, context.root);
  return result;
}
