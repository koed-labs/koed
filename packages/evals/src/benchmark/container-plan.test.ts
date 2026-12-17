import { describe, expect, it } from "vitest";
import {
  attachContainerExecution,
  containerCommand
} from "./container-plan.js";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { runtimeFixture } from "./runtime-manifest.test-fixtures.js";
import type { BenchmarkJob } from "./types.js";

const root = "/repository";
const job = (): BenchmarkJob => ({
  id: "1-tool-choice-example",
  suite: "tool-choice",
  mode: "live",
  repeat: 1,
  profile: { harness: "claude", model: "haiku", reasoning: "low" },
  paid: true,
  model_sessions: 2,
  sessions_by_harness: { claude: 1, codex: 1 },
  exclusive_resources: [],
  evidence: "fixture",
  command: {
    executable: "node",
    cwd: root,
    args: [
      `${root}/packages/evals/dist/tool-choice/live-runner.js`,
      "--guidance",
      "tools-only",
      "--out",
      "__BENCHMARK_JOB_DIRECTORY__/native-report.json"
    ]
  }
});
const context = () => ({
  root,
  runtime: parseContainerRuntimeManifest(runtimeFixture()),
  runtimeHash: "a".repeat(64),
  authGrants: { codex: ["codex-benchmark"], claude: ["claude-benchmark"] },
  selection: { suite: "tool-choice", options: { guidance: "tools-only" } }
});

describe("container plan materialization", () => {
  const harbor = (coding: string, helpers?: string): BenchmarkJob => ({
    ...job(),
    suite: "experience-replay",
    auth_roles: { coding, ...(helpers ? { helpers } : {}) },
    files: {
      "native-config.json": JSON.stringify({
        coding_agent: { harness: "codex" }
      })
    }
  });
  const harborContext = () => ({
    ...context(),
    authGrants: { codex: ["coding-a", "coding-b", "helpers"] }
  });
  it("freezes bounded Claude sharing while reserving the independent Codex helper", () => {
    const source = harbor("claude-benchmark", "codex-benchmark");
    source.files!["native-config.json"] = JSON.stringify({
      coding_agent: { harness: "claude" }
    });
    source.auth_roles!.coding_max_concurrent_readers = 4;
    const resolved = attachContainerExecution(source, context());
    const profile = JSON.parse(resolved.files!["container-profile.json"]!) as {
      auth_grants: { coding: unknown };
    };
    expect(profile.auth_grants.coding).toEqual({
      harness: "claude",
      id: "claude-benchmark",
      max_concurrent_readers: 4
    });
    expect(resolved.exclusive_resources).toEqual([
      "benchmark-auth-grant:codex-benchmark"
    ]);
    expect(attachContainerExecution(source, context()).id).toBe(resolved.id);
    source.auth_roles!.coding_max_concurrent_readers = 2;
    expect(attachContainerExecution(source, context()).id).not.toBe(
      resolved.id
    );
    source.auth_roles!.coding_max_concurrent_readers = undefined;
    expect(
      attachContainerExecution(source, context()).exclusive_resources
    ).toContain("benchmark-auth-grant:claude-benchmark");
    const codex = harbor("coding-a", "helpers");
    codex.auth_roles!.coding_max_concurrent_readers = 4;
    expect(() => attachContainerExecution(codex, harborContext())).toThrow(
      "require Claude"
    );
  });
  it("freezes explicit roles and reserves their grants across controller admission", () => {
    const input = harbor("coding-b", "helpers");
    const resolved = attachContainerExecution(input, harborContext());
    const profile = JSON.parse(resolved.files!["container-profile.json"]!) as {
      auth_grants: unknown;
    };
    expect(profile.auth_grants).toEqual({
      coding: { harness: "codex", id: "coding-b" },
      helpers: { harness: "codex", id: "helpers" }
    });
    expect(resolved.exclusive_resources).toEqual([
      "benchmark-auth-grant:coding-b",
      "benchmark-auth-grant:helpers"
    ]);
    expect(resolved.files!["native-config.json"]).toBe(
      input.files!["native-config.json"]
    );
    expect(attachContainerExecution(input, harborContext())).toEqual(resolved);
    expect(
      attachContainerExecution(harbor("coding-a", "helpers"), harborContext())
        .id
    ).not.toBe(resolved.id);
    const cold = harbor("coding-a");
    cold.command.args.push("--cold-baseline");
    expect(
      attachContainerExecution(cold, harborContext()).exclusive_resources
    ).toEqual(["benchmark-auth-grant:coding-a"]);
  });
  it("rejects missing, wrong-provider and duplicate role grants before execution", () => {
    for (const input of [
      harbor("absent", "helpers"),
      harbor("coding-a", "absent"),
      harbor("coding-a", "coding-a"),
      harbor("coding-a")
    ])
      expect(() => attachContainerExecution(input, harborContext())).toThrow();
    expect(() =>
      attachContainerExecution(harbor("claude-benchmark", "helpers"), {
        ...harborContext(),
        authGrants: {
          ...harborContext().authGrants,
          claude: ["claude-benchmark"]
        }
      })
    ).toThrow("harness pool");
  });
  it("preserves native reservations/host metric view while mapping the actual invocation", () => {
    const source = job();
    const resolved = attachContainerExecution(source, context());
    expect(resolved.command).toEqual(source.command);
    expect(resolved.model_sessions).toBe(2);
    expect(resolved.sessions_by_harness).toEqual({ claude: 1, codex: 1 });
    expect(containerCommand(resolved, root)).toEqual({
      executable: "/usr/local/bin/node",
      cwd: "/opt/koed/evals",
      args: [
        "/opt/koed/evals/dist/tool-choice/live-runner.js",
        "--guidance",
        "tools-only",
        "--out",
        "/results/native-report.json"
      ]
    });
    const changed = context();
    changed.runtime.image.id = `sha256:${"f".repeat(64)}`;
    expect(attachContainerExecution(source, changed).id).not.toBe(resolved.id);
  });
  it("fails closed for missing role grants, implicit guidance and unmapped host paths", () => {
    expect(() =>
      attachContainerExecution(job(), {
        ...context(),
        authGrants: { claude: ["claude-only"] }
      })
    ).toThrow("codex");
    expect(() =>
      attachContainerExecution(job(), {
        ...context(),
        selection: { suite: "tool-choice" }
      })
    ).toThrow("explicit guidance");
    const host = job();
    host.command.args.push("--codex", "/home/operator/codex");
    expect(() => attachContainerExecution(host, context())).toThrow(
      "pinned runtime"
    );
    const input = job();
    input.command.args.push("--input", "/private/unmapped.json");
    expect(() => attachContainerExecution(input, context())).toThrow(
      "Unmapped host"
    );
  });
  it("does not permit socket-bearing or unsupported native engines through a Docker label", () => {
    expect(() =>
      attachContainerExecution(
        { ...job(), suite: "memory-delivery" },
        context()
      )
    ).toThrow("not yet admitted");
    const endpoint = job();
    endpoint.command.args.push(
      "--database-url",
      "postgres://user:secret@host/db"
    );
    expect(() => attachContainerExecution(endpoint, context())).toThrow(
      "owned service"
    );
  });
  it("binds external scorer inputs as immutable files with container-native names", () => {
    const input = job();
    input.mode = "score";
    input.paid = false;
    input.model_sessions = 0;
    input.sessions_by_harness = {};
    input.command.args.push("--score", "/private/trace.json");
    const resolved = attachContainerExecution(input, {
      ...context(),
      inputs: [{ path: "/private/trace.json", sha256: "f".repeat(64) }]
    });
    expect(containerCommand(resolved, root).args.at(-1)).toBe(
      `/inputs/${"f".repeat(64)}/trace.json`
    );
  });
  it("keeps Harbor native orchestration on the host with frozen helper runtime bindings", () => {
    const native = {
      ...job(),
      suite: "experience-replay",
      files: {
        "native-config.json": JSON.stringify({
          coding_agent: { harness: "codex" },
          output_dir: "__BENCHMARK_JOB_DIRECTORY__/native-replay"
        })
      }
    };
    const resolved = attachContainerExecution(native, {
      ...context(),
      authGrants: { codex: ["coding", "helpers"] }
    });
    expect(resolved.execution?.kind).toBe("harbor-controller");
    expect(resolved.files?.["native-config.json"]).toBe(
      native.files["native-config.json"]
    );
    const profile = JSON.parse(resolved.files!["container-profile.json"]!) as {
      auth_grants: unknown;
    };
    expect(profile.auth_grants).toEqual({
      coding: { harness: "codex", id: "coding" },
      helpers: { harness: "codex", id: "helpers" }
    });
    expect(resolved.command.args.slice(-2)).toEqual([
      "--container-profile",
      "__BENCHMARK_JOB_DIRECTORY__/container-profile.json"
    ]);
  });
});
