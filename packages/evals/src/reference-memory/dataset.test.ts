import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as memoryAgentBench from "./memoryagentbench.js";
import { loadReferenceDataset } from "./dataset.js";
import { loadPinnedLongMemEvalPilot } from "./longmemeval.js";

vi.mock("./longmemeval.js", async (original) => ({
  ...(await original<typeof import("./longmemeval.js")>()),
  loadPinnedLongMemEvalPilot: vi.fn()
}));

describe("reference dataset boundary", () => {
  it("keeps gold and question inputs out of multi-session Memory imports", async () => {
    vi.mocked(loadPinnedLongMemEvalPilot).mockResolvedValueOnce({
      sources: [
        {
          schema: "koed-longmemeval-unlabelled-source-v1",
          item_id: "pilot-item-01",
          question: "A separate evaluation question?",
          question_date: "2024/03/01 (Fri) 00:00",
          haystack_dates: ["2024/02/01", "2024/02/03"],
          haystack_session_ids: ["repeated-source-id", "repeated-source-id"],
          haystack_sessions: [
            [{ role: "user", content: "First source statement." }],
            [{ role: "assistant", content: "Second source statement." }]
          ]
        }
      ],
      labels: [
        {
          itemId: "pilot-item-01",
          question_id: "opaque_abs",
          question_type: "single-session-user",
          abstention: true,
          answer: "evaluator-only gold",
          answer_session_ids: [],
          turn_annotations: []
        }
      ],
      pins: {} as Awaited<ReturnType<typeof loadPinnedLongMemEvalPilot>>["pins"]
    });
    const dataset = await loadReferenceDataset(
      "longmemeval",
      "/synthetic-source"
    );
    const history = dataset.histories[0]!;
    expect(history.sourceSessions.sessions).toHaveLength(2);
    expect(
      history.sourceSessions.sessions.map((session) => session.id)
    ).toEqual(["repeated-source-id", "repeated-source-id"]);
    expect(history.sourceSessions.sessions[0]!.messages[0]!.id).not.toBe(
      history.sourceSessions.sessions[1]!.messages[0]!.id
    );
    expect(JSON.stringify(history)).not.toContain("evaluator-only gold");
    expect(JSON.stringify(history)).not.toContain(
      "separate evaluation question"
    );
    expect(JSON.stringify(dataset.setup)).not.toContain("evaluator-only gold");
    const question = dataset.questions[0]!;
    expect(question.memoryQuery).toContain(question.questionDate);
    expect(dataset.readerPrompt(question, "controlled context")).toContain(
      "controlled context"
    );
    const prompts: string[] = [];
    const grade = await dataset.grade(
      question,
      "not enough information",
      async (prompt) => {
        prompts.push(prompt);
        return { text: "yes" };
      }
    );
    expect(grade.value).toBe(1);
    expect(prompts[0]).toContain("evaluator-only gold");
    expect(prompts[0]).toContain("unanswerable question");
  });
});

describe("FactConsolidation task contract", () => {
  it("validates expanded preparation against independently verified source rows, including labels and mappings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-mab-cohort-"));
    const rows = memoryAgentBench.MEMORYAGENTBENCH_EXPANDED_SOURCES.map(
      (source) => ({
        context: `0. Shared ${source.split("_").at(-1)} source history.\n`,
        questions: Array.from(
          { length: 12 },
          (_, i) => `${source} question ${i}?`
        ),
        answers: Array.from({ length: 12 }, (_, i) => [
          `${source} answer ${i}`
        ]),
        metadata: {
          source,
          qa_pair_ids: Array.from({ length: 12 }, (_, i) => `${source}_no${i}`)
        }
      })
    );
    const selection = {
      sources: memoryAgentBench.MEMORYAGENTBENCH_EXPANDED_SOURCES,
      questionsPerSource: 10,
      salt: memoryAgentBench.MEMORYAGENTBENCH_SELECTION_SALT
    };
    // Boundary fixtures: provenance verification itself rejects unpinned bytes
    // in memoryagentbench.test.ts. Here its return value is the trusted source.
    const verification = vi
      .spyOn(memoryAgentBench, "verifyMemoryAgentBenchSource")
      .mockImplementation(() => undefined);
    const sourceRows = vi
      .spyOn(memoryAgentBench, "verifyMemoryAgentBenchSourceRows")
      .mockReturnValue(rows);
    const hash = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const prepare = async (
      edit?: (pilot: memoryAgentBench.MemoryAgentBenchPilot) => void
    ) => {
      const pilot = memoryAgentBench.normalizeMemoryAgentBenchSelection(
        rows,
        selection
      );
      edit?.(pilot);
      const hashes: Record<string, string> = {};
      for (const name of ["history", "questions", "evaluator"] as const) {
        const bytes = JSON.stringify(pilot[name]);
        hashes[name] = hash(bytes);
        await writeFile(join(directory, `${name}.json`), bytes);
      }
      const bytes = JSON.stringify({
        pins: memoryAgentBench.MEMORYAGENTBENCH_PIN,
        hashes,
        selection,
        adaptation: "synthetic expanded source"
      });
      await writeFile(join(directory, "manifest.json"), bytes);
      return { cohortManifestSha256: hash(bytes) };
    };
    try {
      for (const file of [
        "Conflict_Resolution.parquet",
        "eval_other_utils.py",
        "source-rows.json"
      ])
        await writeFile(
          join(directory, file),
          "synthetic source parser boundary"
        );
      const options = await prepare();
      const dataset = await loadReferenceDataset(
        "memoryagentbench",
        directory,
        options
      );
      expect(dataset.histories).toHaveLength(3);
      expect(dataset.questions).toHaveLength(60);
      expect(dataset.setup.selection).toEqual(selection);
      const label = memoryAgentBench.normalizeMemoryAgentBenchSelection(
        rows,
        selection
      ).evaluator[0]!;
      expect(
        (
          await dataset.grade(
            dataset.questions[0]!,
            label.answers[0]!,
            async () => {
              throw new Error("No judge for official deterministic scorer");
            }
          )
        ).value
      ).toBe(1);
      await expect(
        loadReferenceDataset("memoryagentbench", directory)
      ).rejects.toThrow("requires a frozen manifest hash");
      await expect(
        loadReferenceDataset("memoryagentbench", directory, {
          cohortManifestSha256: "wrong"
        })
      ).rejects.toThrow("manifest hash mismatch");
      for (const edit of [
        (pilot: memoryAgentBench.MemoryAgentBenchPilot) => {
          pilot.evaluator[0]!.answers = ["tampered gold"];
        },
        (pilot: memoryAgentBench.MemoryAgentBenchPilot) => {
          pilot.questions[0]!.question = "tampered question";
        },
        (pilot: memoryAgentBench.MemoryAgentBenchPilot) => {
          pilot.questions[0]!.contextId = pilot.history[1]!.contextId;
        },
        (pilot: memoryAgentBench.MemoryAgentBenchPilot) => {
          pilot.history[0]!.sessions[0]!.content += " ";
        },
        (pilot: memoryAgentBench.MemoryAgentBenchPilot) => {
          pilot.evaluator.pop();
        }
      ]) {
        const changedOptions = await prepare(edit);
        await expect(
          loadReferenceDataset("memoryagentbench", directory, changedOptions)
        ).rejects.toThrow("differs from pinned source rows");
      }
      const frozen = await prepare();
      await writeFile(
        join(directory, "questions.json"),
        `${await readFile(join(directory, "questions.json"), "utf8")} `
      );
      await expect(
        loadReferenceDataset("memoryagentbench", directory, frozen)
      ).rejects.toThrow("prepared fixture changed");
    } finally {
      verification.mockRestore();
      sourceRows.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the official query for Memory Answer and all reader arms while preserving prepared sources", async () => {
    const directory = await mkdtemp(join(tmpdir(), "koed-mab-task-"));
    // Synthetic parser fixture only; source-byte verification has separate tests.
    const verification = vi
      .spyOn(memoryAgentBench, "verifyMemoryAgentBenchSource")
      .mockImplementation(() => undefined);
    try {
      const context =
        "0. Example A is in old town.\n1. Example A is in new town.\n";
      const hash = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      const contextId = `mab-context-${hash(context)}`;
      const history = [
        {
          contextId,
          sessions: [
            {
              id: "synthetic-session",
              role: "user",
              kind: "read",
              content: context
            }
          ]
        }
      ];
      const questions = Array.from({ length: 8 }, (_, index) => ({
        id: `synthetic-question-${index}`,
        contextId,
        question: `Synthetic question ${index}?`
      }));
      const evaluator = questions.map((question) => ({
        id: question.id,
        source: "synthetic",
        sourceQaPairId: question.id,
        answers: ["synthetic evaluator label"]
      }));
      const artifacts = {
        history: JSON.stringify(history),
        questions: JSON.stringify(questions),
        evaluator: JSON.stringify(evaluator)
      };
      const importAdaptation = "synthetic-verbatim-import-v1";
      await Promise.all(
        Object.entries(artifacts).map(([name, bytes]) =>
          writeFile(join(directory, `${name}.json`), bytes)
        )
      );
      await writeFile(
        join(directory, "manifest.json"),
        JSON.stringify({
          pins: memoryAgentBench.MEMORYAGENTBENCH_PIN,
          hashes: Object.fromEntries(
            Object.entries(artifacts).map(([name, bytes]) => [
              name,
              hash(bytes)
            ])
          ),
          adaptation: importAdaptation
        })
      );
      await writeFile(
        join(directory, "Conflict_Resolution.parquet"),
        "synthetic source placeholder"
      );
      await writeFile(
        join(directory, "eval_other_utils.py"),
        "synthetic scorer placeholder"
      );
      const dataset = await loadReferenceDataset("memoryagentbench", directory);
      expect(dataset.histories[0]!.fullContext).toBe(context);
      expect(
        dataset.histories[0]!.sourceSessions.sessions[0]!.messages[0]!.content
      ).toBe(context);
      expect(dataset.questions.map((question) => question.id)).toEqual(
        questions.map((question) => question.id)
      );
      expect(dataset.setup.adaptation).toBe(
        `${memoryAgentBench.MEMORYAGENTBENCH_TASK_ADAPTATION}; source import: ${importAdaptation}`
      );
      expect(dataset.setup.reader).toBe(
        memoryAgentBench.MEMORYAGENTBENCH_TASK_ADAPTATION
      );
      for (const question of dataset.questions) {
        expect(question.memoryQuery).toBe(
          memoryAgentBench.buildMemoryAgentBenchHelperQuery(question.question)
        );
        for (const suppliedContext of [
          "",
          context,
          "Retrieved synthetic evidence."
        ]) {
          expect(dataset.readerPrompt(question, suppliedContext)).toBe(
            memoryAgentBench.buildMemoryAgentBenchReaderPrompt(
              suppliedContext,
              question.question
            )
          );
        }
      }
    } finally {
      verification.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
