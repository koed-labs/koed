import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rmdir, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { z } from "zod";
import { assertNoSymlinkComponents } from "../experience-replay/artifacts.js";

type JsonRecord = Record<string, unknown>;
const record = z.record(z.string(), z.unknown());
const score = z
  .object({
    metric: z.enum(["tau_norm", "llm_judge_score"]),
    score: z.number().finite().min(0).max(1).nullable(),
    llm_judge_score: z.number().finite().min(0).max(1),
    llm_judge_responses: z
      .array(
        z
          .object({
            score: z.union([z.literal(0), z.literal(0.5), z.literal(1)]),
            reason: z.string()
          })
          .passthrough()
      )
      .min(1)
  })
  .passthrough()
  .refine(
    (value) => value.score !== null || value.metric === "tau_norm",
    "Only degenerate event ordering may have a null score"
  );
const reportSchema = z.object({
  schemaVersion: z.literal("koed-beam-pilot-report-v1"),
  runId: z.string().min(1),
  setupHash: z.string().min(1),
  status: z.enum(["partial", "completed"]),
  rows: z.array(
    z
      .object({
        id: z.string().min(1),
        questionId: z.string().min(1),
        category: z.string().min(1),
        arm: z.enum(["koed", "full-history", "no-history"]),
        status: z.literal("completed"),
        answer: z.string(),
        score
      })
      .passthrough()
  )
});

/** Only fully scored, uniquely identified rows may suppress native work on resume. */
export function validateBeamResumeReport(
  report: unknown,
  runId: string,
  setupHash: string,
  expectedIds: string[]
): JsonRecord[] {
  const parsed = reportSchema.parse(report);
  if (parsed.runId !== runId || parsed.setupHash !== setupHash)
    throw new Error("BEAM resume report identity or setup does not match");
  const expected = new Set(expectedIds);
  if (!expected.size || expected.size !== expectedIds.length)
    throw new Error("BEAM expected row identities must be nonempty and unique");
  const seen = new Set<string>();
  for (const row of parsed.rows) {
    if (
      !expected.has(row.id) ||
      row.id !== `${row.questionId}-${row.arm}` ||
      seen.has(row.id)
    )
      throw new Error(
        "BEAM resume report has duplicate or unexpected row identities"
      );
    seen.add(row.id);
  }
  if (parsed.status === "completed" && seen.size !== expected.size)
    throw new Error("BEAM completed report lacks expected row coverage");
  return parsed.rows;
}

const ownerSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string().min(1),
  token: z.string().min(1)
});

/** The guard serializes cooperating acquire/reclaim/release operations; uncertain ownership fails closed. */
export async function acquireBeamRunLock(
  directory: string
): Promise<() => Promise<void>> {
  const root = path.resolve(directory);
  await assertNoSymlinkComponents(root);
  if (!(await lstat(root)).isDirectory())
    throw new Error("BEAM run directory is not a directory");
  const file = path.join(root, ".beam-run.lock");
  const guard = `${file}.guard`;
  const token = randomUUID();
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      await mkdir(guard, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(
          "BEAM lock ownership operation is active or uncertain",
          { cause: error }
        );
      throw error;
    }
    try {
      return await operation();
    } finally {
      await rmdir(guard);
    }
  };
  const readOwner = async () => {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const state = await handle.stat();
      if (!state.isFile() || state.nlink !== 1)
        throw new Error("BEAM lock ownership is unsafe");
      const owner = ownerSchema.parse(
        JSON.parse(await handle.readFile("utf8")) as unknown
      );
      const current = await lstat(file);
      if (
        current.dev !== state.dev ||
        current.ino !== state.ino ||
        current.isSymbolicLink()
      )
        throw new Error("BEAM lock ownership changed");
      return { owner, state };
    } finally {
      await handle.close();
    }
  };
  const create = async () => {
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, host: hostname(), token })
      );
      await handle.sync();
      return await handle.stat();
    } finally {
      await handle.close();
    }
  };
  const acquiredIdentity = await guarded(async () => {
    try {
      return await create();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const { owner, state } = await readOwner();
    if (owner.host !== hostname())
      throw new Error("BEAM run lock has an uncertain remote owner");
    try {
      process.kill(owner.pid, 0);
      throw new Error("BEAM run is already owned by a live process");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const current = await lstat(file);
    if (current.dev !== state.dev || current.ino !== state.ino)
      throw new Error("BEAM lock ownership changed");
    await unlink(file);
    return await create();
  });
  let released = false;
  return async () => {
    if (released) return;
    await guarded(async () => {
      const { owner, state } = await readOwner();
      if (
        owner.token !== token ||
        owner.pid !== process.pid ||
        owner.host !== hostname() ||
        state.dev !== acquiredIdentity.dev ||
        state.ino !== acquiredIdentity.ino
      )
        throw new Error("BEAM run lock no longer belongs to this process");
      await unlink(file);
      released = true;
    });
  };
}

export async function appendBeamAttempt(
  directory: string,
  manifest: unknown
): Promise<string> {
  const snapshot = record.parse(manifest);
  await assertNoSymlinkComponents(path.resolve(directory));
  const history = path.join(directory, "attempt-history");
  await mkdir(history, { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(history);
  const file = path.join(
    history,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.json`
  );
  await writeFile(file, JSON.stringify(snapshot, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600
  });
  return file;
}
