import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROMPT_OVERRIDE_DIR_ENV,
  lcmSummaryPromptIds,
  loadPrompt,
  promptFileNames,
  renderPrompt,
  renderPromptWithMetadata,
  renderPromptTemplate
} from "../src/prompt-loader.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

const tempPromptDir = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "koed-prompts-"));
  tempDirs.push(directory);
  return directory;
};

describe("prompt loader", () => {
  it("loads every registered bundled prompt with matching metadata", () => {
    for (const promptId of Object.keys(promptFileNames) as Array<
      keyof typeof promptFileNames
    >) {
      const prompt = loadPrompt(promptId);

      expect(prompt.id).toBe(promptId);
      expect(prompt.version).toMatch(/\S/);
      expect(prompt.body).toMatch(/\S/);
      expect(prompt.sourcePath).toContain(promptFileNames[promptId]);
    }
  });

  it("loads bundled prompts with explicit id and version metadata", () => {
    const prompt = loadPrompt("memory-answer-worker");

    expect(prompt.id).toBe("memory-answer-worker");
    expect(prompt.version).toBe("memory-answer-worker-v13-project-membership");
    expect(prompt.body).toContain(
      "For personalised answers, prioritise relevant user-stated preferences over earlier agent suggestions."
    );
    expect(prompt.body).toContain(
      "do not preemptively decide which directly useful details"
    );
    expect(prompt.body).toContain("working code or patches");
    expect(prompt.body).toContain(
      "must inspect the available underlying implementation and tool records"
    );
    expect(prompt.body).toContain("summary-only answer");
    expect(prompt.body).toContain("prefer `raw_fallback_search`");
    expect(prompt.body).toContain("Include complete working code or patches");
    expect(prompt.body).toContain(
      "a prose paraphrase alone is not an acceptable answer"
    );
    expect(prompt.body).toContain(
      "It does not permit omitting directly useful operational detail"
    );
    expect(prompt.overridden).toBe(false);
    expect(prompt.body).toContain(
      "You are a private local memory/RAG answer worker"
    );
    expect(prompt.body).toContain(
      "answer that supported absence directly, select the minimum supporting evidence, and use memory_status=found"
    );
    expect(prompt.body).toContain(
      "Use memory_status=not_found only when no inspected candidate is genuinely relevant"
    );
    expect(prompt.body).toContain(
      "Read searchHistory, retrievalCoverage, and remainingBudgets before calling a tool"
    );
    expect(prompt.body).toContain(
      "omit clearly superseded prototype, draft, or abandoned details"
    );
    expect(prompt.body).toContain(
      "Do not repeat the old value even to say that it was superseded"
    );
    expect(prompt.body).toContain("concise but operationally complete");
    expect(prompt.body).toContain(
      "Do not reduce a concrete working record to broad advice merely for brevity"
    );
  });

  it("loads one compatible LCM bundle version and both recall routing contracts", () => {
    for (const id of lcmSummaryPromptIds) {
      expect(loadPrompt(id).version).toBe("lcm-ai-client-summary-json-v5");
    }
    const prompt = loadPrompt("memory-answer-tool-description");
    expect(prompt.version).toBe("memory-answer-tool-description-v18");
    expect(prompt.body).toContain(
      "Use search_domain=global for general implementation help or experience from other projects."
    );
    expect(prompt.body).toContain(
      "Default to search_domain=project: all Projects containing this Conversation, using UI membership."
    );
    expect(prompt.body).toContain(
      "Explicit recall_target kind project/folder requires a full owner-scoped reference; omit search_domain/project_id/session_id and Team fields."
    );
  });

  it("uses an override prompt file when KOED_PROMPT_DIR contains a matching path", async () => {
    const directory = await tempPromptDir();
    await writeFile(
      path.join(directory, "mcp-server-instructions.md"),
      [
        "---",
        "id: mcp-server-instructions",
        "version: mcp-server-instructions-test",
        "---",
        "Custom self-hosted MCP instructions."
      ].join("\n")
    );

    const prompt = loadPrompt("mcp-server-instructions", {
      env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
    });

    expect(prompt.version).toBe("mcp-server-instructions-test");
    expect(prompt.overridden).toBe(true);
    expect(prompt.body).toBe("Custom self-hosted MCP instructions.");
  });

  it("falls back to bundled prompts when the override directory omits a file", async () => {
    const directory = await tempPromptDir();
    await mkdir(path.join(directory, "evals"));

    const prompt = loadPrompt("memory-answer-tool-description", {
      env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
    });

    expect(prompt.overridden).toBe(false);
    expect(prompt).toEqual(
      loadPrompt("memory-answer-tool-description", { env: {} })
    );
  });

  it("fails when KOED_PROMPT_DIR does not exist", async () => {
    const directory = await tempPromptDir();
    const missingDirectory = path.join(directory, "missing");

    expect(() =>
      loadPrompt("memory-answer-tool-description", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: missingDirectory }
      })
    ).toThrow(/KOED_PROMPT_DIR directory does not exist/);
  });

  it("fails when KOED_PROMPT_DIR is not a directory", async () => {
    const directory = await tempPromptDir();
    const filePath = path.join(directory, "prompt-root.txt");
    await writeFile(filePath, "not a directory");

    expect(() =>
      loadPrompt("memory-answer-tool-description", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: filePath }
      })
    ).toThrow(/KOED_PROMPT_DIR path is not a directory/);
  });

  it("fails when KOED_PROMPT_DIR is not readable", async () => {
    const directory = await tempPromptDir();
    vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });

    expect(() =>
      loadPrompt("memory-answer-tool-description", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
      })
    ).toThrow(/KOED_PROMPT_DIR directory is not readable/);
  });

  it("fails if an override declares the wrong prompt id", async () => {
    const directory = await tempPromptDir();
    await writeFile(
      path.join(directory, "session-title.md"),
      [
        "---",
        "id: memory-answer-worker",
        "version: bad-override",
        "---",
        "Wrong prompt."
      ].join("\n")
    );

    expect(() =>
      loadPrompt("session-title", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
      })
    ).toThrow(/declares id memory-answer-worker/);
  });

  it("fails if an LCM override omits its required output schema", async () => {
    const directory = await tempPromptDir();
    await writeFile(
      path.join(directory, "lcm-summary-leaf.md"),
      [
        "---",
        "id: lcm-summary-leaf",
        "version: stale-lcm-override",
        "---",
        "Return the previous structured summary contract."
      ].join("\n")
    );

    expect(() =>
      loadPrompt("lcm-summary-leaf", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
      })
    ).toThrow(
      /output_schema <missing>.*lcm-semantic-summary-v1.*Update or remove the incompatible KOED_PROMPT_DIR override/
    );
  });

  it("fails if an override removes code-owned structural placeholders", async () => {
    const directory = await tempPromptDir();
    await writeFile(
      path.join(directory, "session-title.md"),
      [
        "---",
        "id: session-title",
        "version: incomplete-override",
        "---",
        "Generate a title for {{session_id}}."
      ].join("\n")
    );

    expect(() =>
      loadPrompt("session-title", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
      })
    ).toThrow(
      /missing required placeholders for session-title: .*conversation_excerpts/
    );
  });

  it("requires layer-specific attribution in partial-summary overrides", async () => {
    const directory = await tempPromptDir();
    const prompt = loadPrompt("lcm-summary-partial");
    expect(prompt.version).toBe("lcm-ai-client-summary-json-v5");
    expect(prompt.body).toContain("{{attribution_guidance}}");
    await writeFile(
      path.join(directory, "lcm-summary-partial.md"),
      [
        "---",
        "id: lcm-summary-partial",
        "version: custom-partial",
        "output_schema: lcm-semantic-summary-v1",
        "---",
        "Summarize this shard."
      ].join("\n")
    );
    expect(() =>
      loadPrompt("lcm-summary-partial", {
        env: { [PROMPT_OVERRIDE_DIR_ENV]: directory }
      })
    ).toThrow(
      /missing required placeholders for lcm-summary-partial: attribution_guidance/
    );
  });

  it("renders explicit placeholders and fails on missing values", () => {
    expect(renderPromptTemplate("Hello {{ name }}.", { name: "Koed" })).toBe(
      "Hello Koed."
    );

    expect(() => renderPromptTemplate("Hello {{ name }}.", {})).toThrow(
      /unresolved placeholders: name/
    );
  });

  it("preserves Mustache-like syntax supplied as prompt data", () => {
    expect(
      renderPromptTemplate("Conversation:\n{{ conversation }}", {
        conversation: "The template uses {{ name }} as a literal example."
      })
    ).toBe("Conversation:\nThe template uses {{ name }} as a literal example.");
  });

  it("renders dynamic prompts without leaving template placeholders behind", () => {
    const prompt = renderPrompt("session-title", {
      session_id: "session-1",
      external_session_id: "external-1",
      current_title: "none",
      project: "koed",
      title_event_count: 3,
      conversation_excerpts: "1. user: Rename this session."
    });

    expect(prompt).toContain("session_id: session-1");
    expect(prompt).toContain("Rename this session");
    expect(prompt).not.toContain("{{");
  });

  it("returns rendered text with metadata from the same loaded prompt", async () => {
    const directory = await tempPromptDir();
    await writeFile(
      path.join(directory, "mcp-server-instructions.md"),
      [
        "---",
        "id: mcp-server-instructions",
        "version: operator-instructions-v2",
        "---",
        "Custom instructions."
      ].join("\n")
    );

    const prompt = renderPromptWithMetadata(
      "mcp-server-instructions",
      {},
      { env: { [PROMPT_OVERRIDE_DIR_ENV]: directory } }
    );

    expect(prompt.text).toBe("Custom instructions.");
    expect(prompt.version).toBe("operator-instructions-v2");
    expect(prompt.overridden).toBe(true);
  });
});
