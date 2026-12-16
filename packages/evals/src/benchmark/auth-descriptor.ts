import {
  lstat,
  stat as statTarget,
  readFile,
  realpath,
  open,
  unlink,
  rename
} from "node:fs/promises";
import { constants, watch } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { parseEnv } from "node:util";

export function parseBenchmarkClaudeOAuthToken(source: string): string {
  const lines = source
    .split(/\r?\n/u)
    .filter((line) => line.trim() && !line.trim().startsWith("#"));
  let parsed: ReturnType<typeof parseEnv>;
  try {
    parsed = parseEnv(source);
  } catch {
    throw new Error("Claude OAuth grant format is invalid");
  }
  const keys = Object.keys(parsed);
  let token = source.trim();
  if (keys.length) {
    if (
      keys.length !== 1 ||
      lines.length !== 1 ||
      ![
        "CLAUDE_CODE_OAUTH_TOKEN",
        "KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN"
      ].includes(keys[0]!)
    )
      throw new Error(
        "Claude OAuth grant must contain exactly one recognized token assignment"
      );
    token = parsed[keys[0]!]!;
  }
  if (!token || /[\s\0'"`$\\]/u.test(token) || !token.startsWith("sk-ant-oat"))
    throw new Error(
      "Benchmark Claude grant must be an explicit OAuth token without an API-key fallback"
    );
  return token;
}

const grant = z
  .strictObject({
    harness: z.enum(["codex", "claude"]),
    custody: z.literal("benchmark-owned"),
    kind: z.enum(["codex-chatgpt-file", "claude-oauth-token-file"]),
    path: z.string().min(1),
    max_concurrent_readers: z.number().int().min(2).max(4).optional()
  })
  .refine(
    (value) =>
      value.max_concurrent_readers === undefined ||
      (value.harness === "claude" && value.kind === "claude-oauth-token-file"),
    "Shared readers require a native Claude OAuth token grant"
  );
export const benchmarkAuthDescriptorSchema = z.strictObject({
  schema_version: z.literal("koed-benchmark-auth-grants-v1"),
  grants: z.record(
    z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
    grant
  )
});
export type BenchmarkAuthDescriptor = z.infer<
  typeof benchmarkAuthDescriptorSchema
>;
export interface ResolvedBenchmarkAuthGrant {
  id: string;
  harness: "codex" | "claude";
  path: string;
  kind: "codex-chatgpt-file" | "claude-oauth-token-file";
  maxConcurrentReaders?: number;
}

/** Operational credential custody is deliberately outside plan identity and inputs. */
export async function resolveBenchmarkAuthGrants(
  descriptorPath: string | undefined,
  required: Partial<Record<"codex" | "claude", string[]>>
): Promise<ResolvedBenchmarkAuthGrant[]> {
  if (!Object.keys(required).length) return [];
  if (!descriptorPath)
    throw new Error(
      "Container model execution requires an operational --auth-grants descriptor"
    );
  let rawDescriptor: unknown;
  try {
    rawDescriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  } catch {
    throw new Error("Benchmark auth descriptor could not be read or parsed");
  }
  const descriptor = benchmarkAuthDescriptorSchema.parse(rawDescriptor);
  const result: ResolvedBenchmarkAuthGrant[] = [];
  const authorities = new Set<string>();
  for (const [harness, ids] of Object.entries(required)) {
    for (const id of ids) {
      const supplied = descriptor.grants[id];
      if (
        !supplied ||
        supplied.harness !== harness ||
        supplied.kind !==
          (harness === "codex"
            ? "codex-chatgpt-file"
            : "claude-oauth-token-file")
      )
        throw new Error("Container auth grant identity/provider mismatch");
      const file = path.resolve(path.dirname(descriptorPath), supplied.path);
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        (await realpath(file)) !== file ||
        (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error(
          "Container auth grant must be a private benchmark-owned regular file"
        );
      for (const primary of [
        path.join(
          process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
          "auth.json"
        ),
        path.join(
          process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"),
          ".credentials.json"
        )
      ]) {
        // The everyday profile may link to an otherwise canonical grant file.
        const primaryStat = await statTarget(primary).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw new Error("Cannot verify primary authentication ownership");
          }
        );
        if (
          file === primary ||
          (primaryStat?.ino === stat.ino && primaryStat.dev === stat.dev)
        )
          throw new Error(
            "Primary User authentication is not a benchmark-owned grant"
          );
      }
      if (harness === "codex") {
        let authority: unknown;
        try {
          authority = JSON.parse(await readFile(file, "utf8"));
        } catch {
          throw new Error(
            "Benchmark Codex grant authentication file is invalid"
          );
        }
        if (
          !authority ||
          typeof authority !== "object" ||
          !("auth_mode" in authority) ||
          authority.auth_mode !== "chatgpt" ||
          ("OPENAI_API_KEY" in authority &&
            authority.OPENAI_API_KEY !== null &&
            authority.OPENAI_API_KEY !== undefined) ||
          !("tokens" in authority) ||
          !authority.tokens ||
          typeof authority.tokens !== "object" ||
          !("access_token" in authority.tokens) ||
          typeof authority.tokens.access_token !== "string" ||
          !authority.tokens.access_token
        )
          throw new Error(
            "Benchmark Codex grant must use native ChatGPT subscription authentication without an API-key fallback"
          );
        const tokens = authority.tokens as Record<string, unknown>;
        const identity =
          typeof tokens.refresh_token === "string" && tokens.refresh_token
            ? tokens.refresh_token
            : (tokens.access_token as string);
        if (authorities.has(identity))
          throw new Error(
            "Codex grant pool entries must have independent native authorities"
          );
        authorities.add(identity);
      } else {
        parseBenchmarkClaudeOAuthToken(await readFile(file, "utf8"));
      }
      result.push({
        id,
        harness: harness as "codex" | "claude",
        path: file,
        kind: supplied.kind,
        ...(supplied.max_concurrent_readers === undefined
          ? {}
          : {
              maxConcurrentReaders: supplied.max_concurrent_readers
            })
      });
    }
  }
  if (new Set(result.map((grant) => grant.path)).size !== result.length)
    throw new Error(
      "Independent auth grant IDs must refer to distinct authority files"
    );
  return result;
}

export interface BenchmarkAuthLease {
  grants: ResolvedBenchmarkAuthGrant[];
  release(): Promise<void>;
}

const sharedLeaseSchema = z
  .strictObject({
    schema_version: z.literal("koed-benchmark-shared-readers-v1"),
    cap: z.number().int().min(2).max(4),
    holders: z
      .array(
        z.strictObject({
          key: z.string().uuid(),
          pid: z.number().int().positive(),
          planId: z.string(),
          jobId: z.string()
        })
      )
      .min(1)
      .max(4)
  })
  .refine(
    (state) =>
      state.holders.length <= state.cap &&
      new Set(state.holders.map((holder) => holder.key)).size ===
        state.holders.length
  );
type SharedLease = z.infer<typeof sharedLeaseSchema>;
const mutationGuardSchema = z.strictObject({
  schema_version: z.literal("koed-benchmark-auth-mutation-v1"),
  key: z.string().uuid(),
  pid: z.number().int().positive()
});

async function readPrivateLease(file: string): Promise<unknown> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()) ||
      (await realpath(file)) !== file
    )
      throw new Error("Auth lease must be a private owned regular file");
    return JSON.parse(await handle.readFile("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}

// The guard serializes metadata mutations, never credential reads or native processes.
async function acquireMutationGuard(file: string, wait: boolean) {
  const deadline = Date.now() + 5000;
  for (;;) {
    let notify!: () => void;
    const changed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const watcher = watch(path.dirname(file), (_event, filename) => {
      if (filename?.toString() === path.basename(file)) notify();
    });
    const key = randomUUID();
    try {
      let handle;
      try {
        handle = await open(file, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!wait) return undefined;
        if (Date.now() >= deadline)
          throw new Error(
            "Auth mutation guard remained busy; reconciliation required",
            { cause: error }
          );
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () =>
              reject(
                new Error(
                  "Auth mutation guard remained busy; reconciliation required"
                )
              ),
            Math.max(0, deadline - Date.now())
          );
          void changed.then(() => {
            clearTimeout(timeout);
            resolve();
          });
        });
        continue;
      }
      try {
        await handle.writeFile(
          JSON.stringify({
            schema_version: "koed-benchmark-auth-mutation-v1",
            key,
            pid: process.pid
          })
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
      return async () => {
        const contents = mutationGuardSchema.parse(
          await readPrivateLease(file)
        );
        if (contents.key !== key || contents.pid !== process.pid)
          throw new Error(
            "Auth mutation guard ownership changed; reconciliation required"
          );
        await unlink(file);
      };
    } finally {
      watcher.close();
    }
  }
}

async function replaceSharedLease(file: string, state: SharedLease) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(state));
    await handle.sync();
    await handle.close();
    await rename(temporary, file);
  } finally {
    await handle.close();
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

/** Whole native processes/jobs hold authority leases; token values are never inspected. */
export class BenchmarkAuthPool {
  constructor(readonly grants: readonly ResolvedBenchmarkAuthGrant[]) {}

  async tryAcquire(
    required: Partial<Record<"codex" | "claude", number>>,
    owner: { planId: string; jobId: string }
  ): Promise<BenchmarkAuthLease | undefined> {
    const held: {
      grant: ResolvedBenchmarkAuthGrant;
      key: string;
      file: string;
      shared?: boolean;
    }[] = [];
    const release = async () => {
      while (held.length) {
        const entry = held[0]!;
        if (entry.shared) {
          const unlock = (await acquireMutationGuard(
            `${entry.file}.guard`,
            true
          ))!;
          try {
            const state = sharedLeaseSchema.parse(
              await readPrivateLease(entry.file)
            );
            const holder = state.holders.find((item) => item.key === entry.key);
            if (
              state.cap !== entry.grant.maxConcurrentReaders ||
              holder?.pid !== process.pid ||
              holder.planId !== owner.planId ||
              holder.jobId !== owner.jobId
            )
              throw new Error(
                "Auth authority lease ownership changed; reconciliation required"
              );
            state.holders = state.holders.filter(
              (item) => item.key !== entry.key
            );
            if (state.holders.length)
              await replaceSharedLease(entry.file, state);
            else await unlink(entry.file);
          } finally {
            await unlock();
          }
          held.shift();
          continue;
        }
        const contents = JSON.parse(await readFile(entry.file, "utf8")) as {
          key?: string;
        };
        if (contents.key !== entry.key)
          throw new Error(
            "Auth authority lease ownership changed; reconciliation required"
          );
        await unlink(entry.file);
        held.shift();
      }
    };
    try {
      for (const [harness, count] of Object.entries(required)) {
        if (
          count >
          this.grants.filter((grant) => grant.harness === harness).length
        )
          throw new Error(
            `Auth grant pool capacity is insufficient for ${harness}`
          );
        let remaining = count;
        for (const grant of this.grants.filter(
          (grant) => grant.harness === harness
        )) {
          if (!remaining) break;
          const file = `${grant.path}.koed-benchmark-lease`;
          const key = randomUUID();
          if (grant.maxConcurrentReaders !== undefined) {
            if (
              grant.harness !== "claude" ||
              grant.kind !== "claude-oauth-token-file" ||
              !Number.isInteger(grant.maxConcurrentReaders) ||
              grant.maxConcurrentReaders < 2 ||
              grant.maxConcurrentReaders > 4
            )
              throw new Error(
                "Shared readers require a bounded native Claude OAuth grant"
              );
            const unlock = await acquireMutationGuard(`${file}.guard`, false);
            if (!unlock) continue;
            try {
              let state: SharedLease;
              try {
                const parsed = sharedLeaseSchema.safeParse(
                  await readPrivateLease(file)
                );
                if (
                  !parsed.success ||
                  parsed.data.cap !== grant.maxConcurrentReaders ||
                  parsed.data.holders.length >= parsed.data.cap
                )
                  continue;
                state = parsed.data;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                  continue;
                let initial;
                try {
                  initial = await open(file, "wx", 0o600);
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "EEXIST")
                    continue;
                  throw error;
                }
                await initial.close();
                state = {
                  schema_version: "koed-benchmark-shared-readers-v1",
                  cap: grant.maxConcurrentReaders,
                  holders: []
                };
              }
              state.holders.push({ key, pid: process.pid, ...owner });
              await replaceSharedLease(file, state);
              held.push({ grant, key, file, shared: true });
              remaining--;
            } finally {
              await unlock();
            }
            continue;
          }
          let handle;
          try {
            handle = await open(file, "wx", 0o600);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
            throw error;
          }
          held.push({ grant, key, file });
          try {
            await handle.writeFile(
              JSON.stringify({ key, pid: process.pid, ...owner })
            );
            await handle.sync();
          } finally {
            await handle.close();
          }
          remaining--;
        }
        if (remaining) {
          await release();
          return undefined;
        }
      }
      return { grants: held.map((entry) => entry.grant), release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Filesystem notifications provide backpressure without a polling loop. */
  waitForAvailability(
    required: readonly Partial<Record<"codex" | "claude", number>>[],
    signal?: AbortSignal
  ): Promise<void> {
    return new Promise((resolve) => {
      const watchers: ReturnType<typeof watch>[] = [];
      const done = () => {
        for (const watcher of watchers) watcher.close();
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const check = async () => {
        const free: Partial<Record<"codex" | "claude", number>> = {};
        for (const grant of this.grants) {
          const file = `${grant.path}.koed-benchmark-lease`;
          let held = await lstat(file).then(
            () => true,
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return false;
              throw error;
            }
          );
          if (grant.maxConcurrentReaders !== undefined) {
            const guarded = await lstat(`${file}.guard`).then(
              () => true,
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return false;
                throw error;
              }
            );
            if (guarded) continue;
            if (held) {
              const parsed = sharedLeaseSchema.safeParse(
                await readPrivateLease(file).catch(() => undefined)
              );
              held =
                !parsed.success ||
                parsed.data.cap !== grant.maxConcurrentReaders ||
                parsed.data.holders.length >= parsed.data.cap;
            }
          }
          if (!held) free[grant.harness] = (free[grant.harness] ?? 0) + 1;
        }
        if (
          required.some((request) =>
            Object.entries(request).every(
              ([harness, count]) =>
                (free[harness as "codex" | "claude"] ?? 0) >= count
            )
          )
        )
          done();
      };
      for (const directory of new Set(
        this.grants.map((grant) => path.dirname(grant.path))
      ))
        watchers.push(
          watch(directory, (_event, filename) => {
            if (
              filename?.toString().endsWith(".koed-benchmark-lease") ||
              filename?.toString().endsWith(".koed-benchmark-lease.guard")
            )
              void check().catch(done);
          })
        );
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
      else void check().catch(done);
    });
  }
}
