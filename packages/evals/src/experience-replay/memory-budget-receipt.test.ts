import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { capturePrivateMemoryBudgetReceipt } from "./memory-budget-receipt.js";

const identity = {
  taskDigest: `sha256:${"a".repeat(64)}`,
  condition: "relevant" as const,
  repeat: 0
};
const expected = {
  questionId: "00000000-0000-4000-8000-000000000001",
  ownerUserId: "owner-private"
};
const budget = {
  wallTimeMs: 100,
  searches: 3,
  expansions: 2,
  candidates: 50,
  evidenceItems: 50,
  evidenceTokens: 24000,
  promptTokens: 48000,
  attempts: 1
};
const response = () => ({
  question: {
    id: expected.questionId,
    ownerUserId: expected.ownerUserId,
    origin: "mcp_memory_answer",
    status: "answered",
    question: "private-query",
    answer: "private-answer",
    localMemoryWorker: {
      memoryStatus: "insufficient",
      usedFallback: false,
      searchCount: 1,
      expandCount: 1,
      prompt: "private-prompt"
    },
    retrieval: {
      text: "private-source-body",
      searches: [{ query: "private-query", hitCount: 2 }],
      expansions: [
        { nodeId: "private-node", sourceItemCount: 2, omittedSourceCount: 17 }
      ],
      trace: {
        truncated: false,
        budgets: {
          configured: budget,
          consumed: budget,
          remaining: budget,
          exhausted: ["evidence_tokens"]
        },
        orderedErrors: ["private-error-secret"]
      }
    }
  }
});

describe("private Memory budget receipt", () => {
  it("captures actual allowlisted budgets/counts privately and idempotently without source identity or text", async () => {
    const runRoot = await mkdtemp(
      path.join(os.tmpdir(), "koed-budget-receipt-")
    );
    try {
      const target = { runRoot, executionGeneration: 1 };
      expect(
        await capturePrivateMemoryBudgetReceipt(
          target,
          identity,
          expected,
          response()
        )
      ).toBe("captured");
      expect(
        await capturePrivateMemoryBudgetReceipt(
          target,
          identity,
          expected,
          response()
        )
      ).toBe("captured");
      const directory = path.join(runRoot, "private/memory-budget-receipts");
      const names = await readdir(directory);
      expect(names).toHaveLength(1);
      const filename = path.join(directory, names[0]!);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(filename)).mode & 0o777).toBe(0o600);
      const contents = await readFile(filename, "utf8");
      expect(JSON.parse(contents) as unknown).toMatchObject({
        status: "captured",
        diagnostic: {
          budgets: {
            configured: budget,
            consumed: budget,
            remaining: budget,
            exhausted: ["evidence_tokens"]
          },
          expansions: {
            completeness: "complete",
            records: [
              { ordinal: 1, deliveredSourceCount: 2, omittedSourceCount: 17 }
            ]
          }
        }
      });
      for (const value of [
        expected.questionId,
        expected.ownerUserId,
        "private-query",
        "private-answer",
        "private-prompt",
        "private-source-body",
        "private-node",
        "private-error-secret"
      ])
        expect(contents).not.toContain(value);
      const changed = response();
      changed.question.retrieval.expansions[0]!.sourceItemCount = 1;
      expect(
        await capturePrivateMemoryBudgetReceipt(
          target,
          identity,
          expected,
          changed
        )
      ).toBe("unavailable");
      expect(await readFile(filename, "utf8")).toBe(contents);
    } finally {
      await rm(runRoot, { recursive: true, force: true });
    }
  });

  it("keeps missing/malformed budget and expansion values unknown rather than zero", async () => {
    const runRoot = await mkdtemp(
      path.join(os.tmpdir(), "koed-budget-receipt-")
    );
    try {
      const value = response();
      Object.assign(value.question.retrieval, {
        expansions: [{ sourceItemCount: "2" }],
        trace: {}
      });
      expect(
        await capturePrivateMemoryBudgetReceipt(
          { runRoot, executionGeneration: 1 },
          identity,
          expected,
          value
        )
      ).toBe("incomplete");
      const directory = path.join(runRoot, "private/memory-budget-receipts");
      const names = await readdir(directory);
      expect(
        JSON.parse(
          await readFile(path.join(directory, names[0]!), "utf8")
        ) as unknown
      ).toMatchObject({
        diagnostic: {
          budgets: null,
          budgetCompleteness: "unknown",
          expansions: {
            records: [{ deliveredSourceCount: null, omittedSourceCount: null }],
            completeness: "incomplete"
          }
        }
      });
    } finally {
      await rm(runRoot, { recursive: true, force: true });
    }
  });

  it.each(["ownerUserId", "id", "origin", "encrypted"])(
    "requires the exact authorized hydrated question before writing: %s",
    async (field) => {
      const runRoot = await mkdtemp(
        path.join(os.tmpdir(), "koed-budget-receipt-")
      );
      try {
        const value = response();
        if (field === "encrypted")
          Object.assign(value.question.retrieval, { contentEncrypted: true });
        else Object.assign(value.question, { [field]: "foreign" });
        expect(
          await capturePrivateMemoryBudgetReceipt(
            { runRoot, executionGeneration: 1 },
            identity,
            expected,
            value
          )
        ).toBe("unavailable");
        expect(await readdir(runRoot)).toEqual([]);
      } finally {
        await rm(runRoot, { recursive: true, force: true });
      }
    }
  );

  it("rejects symlink output paths without writing outside the private run", async () => {
    const runRoot = await mkdtemp(
      path.join(os.tmpdir(), "koed-budget-receipt-")
    );
    const outside = await mkdtemp(
      path.join(os.tmpdir(), "koed-budget-outside-")
    );
    try {
      await symlink(outside, path.join(runRoot, "private"));
      expect(
        await capturePrivateMemoryBudgetReceipt(
          { runRoot, executionGeneration: 1 },
          identity,
          expected,
          response()
        )
      ).toBe("unavailable");
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(runRoot, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
