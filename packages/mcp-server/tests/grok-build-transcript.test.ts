import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  grokBuildBoundary,
  grokBuildDigest,
  grokBuildTranscriptPath,
  grokBuildTurnLimit,
  parseGrokBuildTurn,
  readGrokBuildTurn,
  type GrokBuildInstallation
} from "../src/grok-build-transcript.js";
import {
  assistantRecord,
  ended,
  exampleTurn,
  folder,
  jsonl,
  prompt,
  reply,
  session,
  toolRecord,
  transcript,
  userRecord
} from "./grok-build-fixtures.js";

const expected = {
  promptDigest: grokBuildDigest(prompt),
  answerDigest: grokBuildDigest(reply)
};
async function fixture(installation: GrokBuildInstallation) {
  const profile = await realpath(
    await mkdtemp(path.join(tmpdir(), "koed-grok-"))
  );
  onTestFinished(() => rm(profile, { force: true, recursive: true }));
  const source = { profile, installation, folder, sessionId: session };
  const target = path.join(
    profile,
    installation === "cli" ? "agent-host/projects" : "projects",
    transcript
  );
  expect(grokBuildTranscriptPath(source)).toBe(target);
  await mkdir(path.dirname(target), { recursive: true });
  const bytes = exampleTurn(installation === "desktop");
  await writeFile(target, bytes);
  const end = await grokBuildBoundary(source, target);
  if (!end) throw new Error("missing fixture");
  return { source, target, end, bytes };
}

describe.each(["cli", "desktop"] as const)("Grok Build %s", (installation) => {
  const desktop = installation === "desktop";
  it("keeps exact messages and structured calls without intermediate prose", () => {
    const literal =
      "\n<timestamp>now</timestamp>\n<user_query>\n🐝\n</user_query>\n";
    const bytes = exampleTurn(desktop, literal);
    expect(parseGrokBuildTurn(installation, bytes)).toEqual({
      prompt: literal,
      answer: reply,
      tools: [
        {
          line: 1,
          block: 1,
          name: "test_fact",
          value: { detail: "tool only" },
          kind: "call"
        }
      ],
      digest: grokBuildDigest(bytes),
      lines: desktop ? 4 : 3
    });
  });
  it.each(
    [
      [{ id: "" }],
      [{ id: 7 }],
      [{ id: "x".repeat(513) }],
      [{ name: "bad heading" }],
      [{ id: "same" }, { id: "same" }]
    ].map((parts) => ({ parts }))
  )(
    "preserves completed messages with unusable tool metadata %j",
    ({ parts }) => {
      const bytes = jsonl(
        userRecord(desktop),
        {
          role: "assistant",
          message: {
            content: [
              { type: "text", text: "intermediate" },
              ...parts.map((part) => ({
                type: "tool_use",
                name: "lookup",
                input: {},
                ...part
              }))
            ]
          }
        },
        assistantRecord(reply),
        ...(desktop ? [ended] : [])
      );
      expect(parseGrokBuildTurn(installation, bytes)).toMatchObject({
        prompt,
        answer: reply,
        tools: []
      });
    }
  );

  it("rejects partial, invalid, oversized and mixed ranges", () => {
    const bytes = exampleTurn(desktop);
    const invalidUtf8 = Buffer.from(bytes);
    invalidUtf8[invalidUtf8.indexOf("🐝")] = 255;
    for (const range of [
      bytes.subarray(0, -1),
      invalidUtf8,
      Buffer.alloc(grokBuildTurnLimit + 1, 10),
      Buffer.concat([bytes, bytes]),
      exampleTurn(!desktop),
      Buffer.concat([Buffer.from("{broken}\n"), bytes]),
      ...[
        { type: "unknown" },
        {
          role: "assistant",
          message: { content: [{ type: "thinking", text: "private" }] }
        },
        userRecord(desktop),
        ended,
        assistantRecord("earlier")
      ].map((record) =>
        jsonl(
          userRecord(desktop),
          record,
          assistantRecord(reply),
          ...(desktop ? [ended] : [])
        )
      ),
      jsonl(userRecord(desktop), toolRecord, ...(desktop ? [ended] : [])),
      jsonl(userRecord(desktop), assistantRecord(reply), {
        ...ended,
        status: "error"
      })
    ])
      expect(parseGrokBuildTurn(installation, range)).toBeNull();
  });
  it("reads just the requested bytes across resume, later appends and duplicate replay", async () => {
    const { source, target, end: start, bytes } = await fixture(installation);
    await appendFile(target, bytes);
    const end = (await grokBuildBoundary(source, target))!;
    await appendFile(target, exampleTurn(desktop, "later"));
    for (let i = 0; i < 2; i++) {
      const turn = await readGrokBuildTurn(source, start, end, expected);
      expect(turn).toMatchObject({
        source: { sourceKind: "grok-build-" + installation },
        prompt,
        answer: reply,
        startOffset: bytes.length,
        endOffset: bytes.length * 2
      });
    }
    expect(await readGrokBuildTurn(source, null, end, expected)).toBeNull();
  });
  it("rejects mismatched claims and changed bytes", async () => {
    const { source, target, end, bytes } = await fixture(installation);
    expect(await readGrokBuildTurn(source, null, end, expected)).toMatchObject({
      prompt,
      answer: reply
    });
    for (const key of ["promptDigest", "answerDigest", "rangeDigest"])
      expect(
        await readGrokBuildTurn(source, null, end, {
          ...expected,
          [key]: "bad"
        })
      ).toBeNull();
    await writeFile(target, bytes.toString().replace("tool only", "tool edit"));
    expect(
      await readGrokBuildTurn(source, null, end, {
        ...expected,
        rangeDigest: grokBuildDigest(bytes)
      })
    ).toBeNull();
    await writeFile(target, bytes.subarray(0, -1));
    expect(await readGrokBuildTurn(source, null, end, expected)).toBeNull();
  });
  it("rejects stale paths, symlinks and file replacement even with identical content", async () => {
    const { source, target, end, bytes } = await fixture(installation);
    expect(
      await grokBuildBoundary(source, target + "/../" + path.basename(target))
    ).toBeNull();
    expect(
      await grokBuildBoundary({ ...source, sessionId: "../other" }, target)
    ).toBeNull();
    expect(
      await grokBuildBoundary({ ...source, folder: "/other" }, target)
    ).toBeNull();
    await rename(target, target + ".old");
    await symlink(target + ".old", target);
    expect(await grokBuildBoundary(source, target)).toBeNull();
    await rename(target, target + ".link");
    await writeFile(target, bytes);
    expect(await readGrokBuildTurn(source, null, end, expected)).toBeNull();
    const parent = path.dirname(target);
    await rename(parent, parent + ".old");
    await symlink(parent + ".old", parent);
    expect(await grokBuildBoundary(source, target)).toBeNull();
  });
});

it("binds a fresh CLI generation to the request offset, both messages and the Stop file", async () => {
  const { source, target, end: start, bytes } = await fixture("cli");
  await rename(target, target + ".old");
  const range = Buffer.concat([Buffer.alloc(bytes.length, 0xff), bytes]);
  await writeFile(target, range);
  const end = (await grokBuildBoundary(source, target))!;
  const proof = { ...expected, initialOffset: start.offset };
  expect((await readGrokBuildTurn(source, start, end, proof))?.bytes).toEqual(
    bytes
  );
  for (const change of [
    { initialOffset: 0 },
    { promptDigest: "wrong" },
    { answerDigest: "wrong" }
  ])
    expect(
      await readGrokBuildTurn(source, start, end, { ...proof, ...change })
    ).toBeNull();
  await rename(target, target + ".replaced");
  await writeFile(target, range);
  expect(await readGrokBuildTurn(source, start, end, proof)).toBeNull();
});

it("accepts an atomic CLI rewrite only with proof of the prior live bytes", async () => {
  const { source, target, end: start, bytes } = await fixture("cli");
  await rename(target, target + ".old");
  await writeFile(target, Buffer.concat([bytes, bytes]));
  const end = (await grokBuildBoundary(source, target))!;
  const signedPrefix = {
    startOffset: 0,
    endOffset: bytes.length,
    digest: grokBuildDigest(bytes)
  };
  expect(await readGrokBuildTurn(source, start, end, expected)).toBeNull();
  expect(
    await readGrokBuildTurn(source, start, end, { ...expected, signedPrefix })
  ).toMatchObject({ prompt, answer: reply });
  for (const override of [
    { startOffset: -1 },
    { endOffset: bytes.length - 1 },
    { digest: "f".repeat(64) }
  ])
    expect(
      await readGrokBuildTurn(source, start, end, {
        ...expected,
        signedPrefix: { ...signedPrefix, ...override }
      })
    ).toBeNull();
  await writeFile(
    target,
    Buffer.concat([Buffer.alloc(bytes.length, 32), bytes])
  );
  expect(
    await readGrokBuildTurn(source, start, end, { ...expected, signedPrefix })
  ).toBeNull();
});
