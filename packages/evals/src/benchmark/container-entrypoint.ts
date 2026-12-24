import { mkdir, readFile, symlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const invocationSchema = z.strictObject({
  schema_version: z.literal("koed-benchmark-container-invocation-v1"),
  args: z.array(z.string().refine((value) => !value.includes("\0"))).min(1),
  auth_harnesses: z.array(z.enum(["codex", "claude"]))
});

/** Trusted bootstrap only; no native/home state is inherited from the host. */
export async function runContainerEntrypoint(file: string): Promise<number> {
  if (
    file !== "/results/container-invocation.json" ||
    process.env.KOED_BENCHMARK_CONTAINER_POLICY !== "koed-clean-container-v1"
  )
    throw new Error("Invalid clean-container invocation boundary");
  const invocation = invocationSchema.parse(
    JSON.parse(await readFile(file, "utf8"))
  );
  if (
    !invocation.args[0]?.startsWith("/opt/koed/evals/dist/") ||
    invocation.args[0].includes("..")
  )
    throw new Error("Container adapter is not runtime-owned");
  for (const directory of [
    "/tmp/koed/home",
    "/tmp/koed/home/.codex",
    "/tmp/koed/home/.claude",
    "/tmp/koed/state",
    "/tmp/koed/tmp",
    "/tmp/koed/xdg-config",
    "/tmp/koed/xdg-data",
    "/tmp/koed/xdg-cache"
  ])
    await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const harness of invocation.auth_harnesses) {
    if (harness === "codex")
      await symlink("/auth/codex.json", "/tmp/koed/home/.codex/auth.json");
    else {
      const token = (await readFile("/auth/claude-token", "utf8")).trim();
      if (!token || /[\r\n\0]/u.test(token))
        throw new Error("Invalid benchmark Claude token grant");
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
  }
  const child = spawn("/usr/local/bin/node", invocation.args, {
    cwd: "/opt/koed/evals",
    env: process.env,
    stdio: "inherit",
    shell: false
  });
  const stop = (signal: NodeJS.Signals) => child.kill(signal);
  const interrupt = () => stop("SIGINT");
  const terminate = () => stop("SIGTERM");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runContainerEntrypoint(process.argv[2] ?? "").then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write(
        "Controlled container adapter initialization failed\n"
      );
      process.exitCode = 1;
    }
  );
}
