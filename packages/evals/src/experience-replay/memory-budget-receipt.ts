import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { memoryDiagnosticView } from "../benchmark/memory-diagnostic-view.js";
import { projectAuthorizedMemoryAnswerQuestion } from "./core/memory-answer-diagnostics.js";
import {
  CONDITIONS,
  ORACLE_CONDITIONS,
  ORACLE_REPEATED_CONDITIONS
} from "./core/schedule.js";
import {
  assertNoSymlinkComponents,
  readTextFileNoFollow,
  validateExistingRunDirectory,
  writeTextArtifactAtomic
} from "./artifacts.js";
import type { AttemptTelemetryIdentity } from "./telemetry.js";

export interface PrivateMemoryBudgetReceiptTarget {
  runRoot: string;
  executionGeneration: number;
}
export type MemoryBudgetReceiptStatus =
  | "captured"
  | "incomplete"
  | "unavailable";
const MAX_RECEIPT_BYTES = 64 * 1024;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The hydrated API response is authorized before any projection or private write. */
export async function capturePrivateMemoryBudgetReceipt(
  target: PrivateMemoryBudgetReceiptTarget,
  identity: AttemptTelemetryIdentity,
  expected: { questionId: string; ownerUserId: string },
  response: unknown
): Promise<MemoryBudgetReceiptStatus> {
  try {
    projectAuthorizedMemoryAnswerQuestion(response, expected);
    if (
      !/^sha256:[a-f0-9]{64}$/.test(identity.taskDigest) ||
      ![
        ...CONDITIONS,
        ...ORACLE_CONDITIONS,
        ...ORACLE_REPEATED_CONDITIONS
      ].includes(identity.condition) ||
      !Number.isSafeInteger(identity.repeat) ||
      identity.repeat < 0 ||
      !Number.isSafeInteger(target.executionGeneration) ||
      target.executionGeneration < 0 ||
      !/^[a-f0-9-]{36}$/i.test(expected.questionId)
    )
      return "unavailable";
    const question = record(record(response).question);
    const view = memoryDiagnosticView({
      localMemoryWorker: question.localMemoryWorker,
      evidenceBundle: { retrieval: question.retrieval }
    });
    const status =
      view.budgetCompleteness === "complete" &&
      view.expansions.completeness === "complete"
        ? "captured"
        : "incomplete";
    const binding = {
      taskDigest: identity.taskDigest,
      condition: identity.condition,
      repeat: identity.repeat,
      executionGeneration: target.executionGeneration,
      questionKey: hash(expected.questionId)
    };
    const contents =
      JSON.stringify({
        schema: "koed-private-memory-budget-receipt-v1",
        binding,
        status,
        diagnostic: view
      }) + "\n";
    if (Buffer.byteLength(contents) > MAX_RECEIPT_BYTES) return "unavailable";
    const repository = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../.."
    );
    const runRoot = await validateExistingRunDirectory(
      target.runRoot,
      repository
    );
    let directory = runRoot;
    for (const name of ["private", "memory-budget-receipts"]) {
      directory = path.join(directory, name);
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      await assertNoSymlinkComponents(directory);
      const stat = await lstat(directory);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        return "unavailable";
    }
    const relative = `private/memory-budget-receipts/${hash(JSON.stringify(binding))}.json`;
    try {
      await writeTextArtifactAtomic(runRoot, relative, contents);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        return "unavailable";
      const filename = path.join(runRoot, relative);
      const stat = await lstat(filename);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid()) ||
        (await readTextFileNoFollow(filename, MAX_RECEIPT_BYTES)) !== contents
      )
        return "unavailable";
    }
    return status;
  } catch {
    // Optional diagnostics cannot replace the original task grade or worker failure.
    return "unavailable";
  }
}
