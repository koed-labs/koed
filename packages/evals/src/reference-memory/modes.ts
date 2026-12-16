import { readFile } from "node:fs/promises";
import { runReferenceCli } from "./cli.js";
import { runLongMemEvalRetrievalCli } from "./retrieval-cli.js";

type Mode = "qa" | "retrieval";
const mode = (value: unknown): Mode => {
  if (value !== "qa" && value !== "retrieval")
    throw new Error("LongMemEval mode must be qa or retrieval");
  return value;
};
const defaults = {
  qa: (args: string[]) => runReferenceCli("longmemeval", args),
  retrieval: runLongMemEvalRetrievalCli,
  output: (text: string) => {
    process.stdout.write(text);
  }
};

/** Select a declared method before its own strict configuration validation. */
export async function runLongMemEvalCli(
  args: string[],
  overrides: Partial<typeof defaults> = {}
): Promise<number> {
  const deps = { ...defaults, ...overrides };
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    deps.output(
      "benchmark longmemeval --config <private.json> [--mode qa|retrieval] [--plan | --resume <directory>]\n" +
        "evaluation_mode selects the method in configuration; omission preserves QA.\n" +
        "Retrieval reports any/all evidence recall and NDCG without an answer judge.\n" +
        "QA uses a reader and the declared judge; the default judge is gpt-6-luna/high.\n"
    );
    return 0;
  }
  const forwarded: string[] = [];
  let requested: Mode | undefined;
  let config: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--mode") {
      if (requested) throw new Error("Duplicate --mode");
      requested = mode(args[++index]);
      continue;
    }
    forwarded.push(argument);
    if (argument === "--config") {
      if (config) throw new Error("Duplicate --config");
      config = args[++index];
      if (!config || config.startsWith("--"))
        throw new Error("--config requires a private configuration file");
      forwarded.push(config);
    }
  }
  if (!config) throw new Error("--config is required");
  const parsed: unknown = JSON.parse(await readFile(config, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("LongMemEval configuration must be an object");
  const configured = (parsed as Record<string, unknown>).evaluation_mode;
  const declared = configured === undefined ? undefined : mode(configured);
  if (requested && declared && requested !== declared)
    throw new Error("--mode conflicts with configuration evaluation_mode");
  return deps[requested ?? declared ?? "qa"](forwarded);
}
