import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { NativeHarness } from "./native-client.js";

const execute = promisify(execFile);
export function benchmarkGuidanceCatalog(moduleUrl: string): {
  guidancePath: string;
  repositoryRoot: string | null;
} {
  const modulePath = fileURLToPath(moduleUrl);
  if (modulePath === "/opt/koed/evals/dist/benchmark/guidance.js") {
    return {
      guidancePath: "/opt/koed/evals/prompts/codex-global-agent-guidance.md",
      repositoryRoot: null
    };
  }
  if (
    !/\/packages\/evals\/(?:src\/benchmark\/guidance\.ts|dist\/benchmark\/guidance\.js)$/.test(
      modulePath.split(path.sep).join("/")
    )
  ) {
    throw new Error("Unsupported benchmark guidance catalog layout");
  }
  const repositoryRoot = fileURLToPath(new URL("../../../../", moduleUrl));
  return {
    guidancePath: path.join(
      repositoryRoot,
      "prompts/codex-global-agent-guidance.md"
    ),
    repositoryRoot
  };
}

const catalog = benchmarkGuidanceCatalog(import.meta.url);
export const canonicalBenchmarkGuidancePath = catalog.guidancePath;
export type BenchmarkGuidanceCondition =
  | "tools-only"
  | "koed-standard"
  | "provided_custom";

export interface BenchmarkGuidance {
  condition: BenchmarkGuidanceCondition;
  text: string | null;
  sha256: string | null;
  repositoryCommit: string | null;
}

export async function resolveBenchmarkGuidance(
  args: readonly string[]
): Promise<BenchmarkGuidance> {
  const option = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (args.lastIndexOf(name) !== index) throw new Error(`Duplicate ${name}`);
    const value = args[index + 1];
    if (!value?.trim() || value.startsWith("--"))
      throw new Error(`${name} requires a value`);
    return value;
  };
  const requested = option("--guidance");
  const provided = option("--agents-guidance");
  if (requested !== undefined && provided !== undefined)
    throw new Error("--guidance and --agents-guidance cannot be combined");
  if (
    requested !== undefined &&
    requested !== "tools-only" &&
    requested !== "koed-standard"
  )
    throw new Error("--guidance must be tools-only or koed-standard");
  const condition = provided ? "provided_custom" : (requested ?? "tools-only");
  if (condition === "tools-only")
    return { condition, text: null, sha256: null, repositoryCommit: null };
  const bytes = await readFile(provided ?? canonicalBenchmarkGuidancePath);
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true
  }).decode(bytes);
  if (!text.trim()) throw new Error("Benchmark guidance must not be empty");
  let repositoryCommit: string | null = null;
  if (condition === "koed-standard" && catalog.repositoryRoot !== null) {
    try {
      const { stdout } = await execute("git", ["rev-parse", "HEAD"], {
        cwd: catalog.repositoryRoot
      });
      if (/^[a-f0-9]{40}$/.test(stdout.trim()))
        repositoryCommit = stdout.trim();
    } catch {
      /* Packaged runtimes may omit Git metadata; content identity remains exact. */
    }
  }
  return {
    condition,
    text,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    repositoryCommit
  };
}

export function benchmarkGuidanceProvenance(
  guidance: BenchmarkGuidance,
  harness: NativeHarness
) {
  return {
    schemaVersion: "koed-benchmark-guidance-v1",
    condition: guidance.condition,
    workspaceGuidance: guidance.text === null ? "none" : "provided",
    workspaceGuidanceSha256: guidance.sha256,
    source:
      guidance.condition === "koed-standard"
        ? "prompts/codex-global-agent-guidance.md"
        : guidance.condition === "provided_custom"
          ? "provided_file"
          : null,
    sourceRepositoryCommit: guidance.repositoryCommit,
    channel:
      guidance.text === null
        ? "none"
        : harness === "codex"
          ? "workspace_AGENTS.md"
          : "workspace_CLAUDE.md",
    externalInstructionIsolation:
      "requires_clean_runtime_home_and_ancestors_not_established_by_workspace_writer",
    nativeBuiltinTools:
      harness === "claude"
        ? "Read"
        : "native_codex_tools_with_read_only_sandbox",
    limitation:
      "MCP fixtures and task prompts are unchanged by this condition. Native builtin tool names and capabilities differ between harnesses; workspace instruction loading is requested, not an observation of model compliance."
  };
}

export async function writeBenchmarkGuidance(
  workspace: string,
  harness: NativeHarness,
  guidance: BenchmarkGuidance
): Promise<void> {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const existing = await lstat(path.join(workspace, name)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    );
    if (existing)
      throw new Error("Subject workspace already contains native instructions");
  }
  if (guidance.text !== null)
    await writeFile(
      path.join(workspace, harness === "codex" ? "AGENTS.md" : "CLAUDE.md"),
      guidance.text,
      { flag: "wx", mode: 0o600 }
    );
}
