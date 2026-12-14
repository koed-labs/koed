import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listAntigravityHistoricalSessionFolders,
  listAntigravitySessionFolderMetadata
} from "../src/antigravity-session-list.js";

const sessionA = "f73480a1-a5dd-4fa0-ae75-aa2d8ffa4f72";
const sessionB = "39bdf04f-2008-4129-a62b-256e1a05ac52";
const sessionC = "39bdf04f-2008-4129-a62b-256e1a05ac53";
const sessionD = "39bdf04f-2008-4129-a62b-256e1a05ac54";
const directories: string[] = [];

const fakeAgy = async (listHandler: string, additionalDirectories = false) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "koed-antigravity-acp-"));
  directories.push(cwd);
  const executablePath = path.join(cwd, "agy");
  await writeFile(
    executablePath,
    `#!${process.execPath}
const readline = require("node:readline");
if (process.argv[2] !== "acp" || process.env.MEMORY_API_TOKEN) process.exit(7);
const write = (id, result) => process.stdout.write(JSON.stringify({jsonrpc: "2.0", id, result}) + "\\n");
readline.createInterface({input: process.stdin}).on("line", (line) => {
  const {id, method, params} = JSON.parse(line);
  if (method === "initialize") {
    write(id, {protocolVersion: 1, agentCapabilities: {sessionCapabilities: ${JSON.stringify(
      {
        list: {},
        ...(additionalDirectories ? { additionalDirectories: {} } : {})
      }
    )}}});
  } else if (method === "session/list") {
    if (params.cwd) process.exit(7);
    ${listHandler}
  } else {
    process.exit(7);
  }
});`,
    { mode: 0o700 }
  );
  return { cwd, executablePath };
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

describe.skipIf(process.platform === "win32")(
  "Antigravity ACP Folder list",
  () => {
    it("uses native session Folders, paginates, and discards invalid or conflicting associations", async () => {
      const options = await fakeAgy(`
      if (!params.cursor) {
        write(id, {sessions: [
          {sessionId: "${sessionA}", cwd: "/project/alpha", title: "transient title"},
          {sessionId: "${sessionB}", cwd: "/project/beta"},
          {sessionId: "${sessionD}", cwd: "relative/folder"},
          {sessionId: "../../invalid-id", cwd: "/project/ignored"}
        ], nextCursor: "page-2"});
      } else if (params.cursor === "page-2") {
        write(id, {sessions: [
          {sessionId: "${sessionB}", cwd: "/project/gamma"},
          {sessionId: "${sessionC}", cwd: "/project/delta"}
        ]});
      } else {
        process.exit(7);
      }`);
      await expect(
        listAntigravitySessionFolderMetadata({
          ...options,
          env: { ...process.env, MEMORY_API_TOKEN: "synthetic-do-not-forward" }
        })
      ).resolves.toEqual(
        new Map([
          [sessionA, { cwd: "/project/alpha" }],
          [sessionC, { cwd: "/project/delta" }]
        ])
      );
    });

    it("retains advertised explicit roots, preserves missing metadata, and drops conflicts", async () => {
      const options = await fakeAgy(
        `if (!params.cursor) {
          write(id, {sessions: [
            {sessionId: "${sessionA}", cwd: "/project/alpha", additionalDirectories: ["/extras/z", "/extras/a"]},
            {sessionId: "${sessionB}", cwd: "/project/beta"},
            {sessionId: "${sessionC}", cwd: "/project/delta", additionalDirectories: []},
            {sessionId: "${sessionD}", cwd: "/project/gamma"}
          ], nextCursor: "page-2"});
        } else {
          write(id, {sessions: [
            {sessionId: "${sessionA}", cwd: "/project/alpha", additionalDirectories: ["/extras/a", "/extras/z"]},
            {sessionId: "${sessionC}", cwd: "/project/delta"},
            {sessionId: "${sessionD}", cwd: "/project/gamma", additionalDirectories: ["relative/path"]}
          ]});
        }`,
        true
      );
      await expect(
        listAntigravitySessionFolderMetadata(options)
      ).resolves.toEqual(
        new Map([
          [
            sessionA,
            {
              cwd: "/project/alpha",
              additionalDirectories: ["/extras/a", "/extras/z"]
            }
          ],
          [sessionB, { cwd: "/project/beta" }]
        ])
      );
      await expect(
        listAntigravityHistoricalSessionFolders(options)
      ).resolves.toEqual(
        new Map([
          [sessionA, "/project/alpha"],
          [sessionB, "/project/beta"]
        ])
      );
    });

    it("starts read-only ACP with the native Gemini API-key profile settings", async () => {
      const options = await fakeAgy(`
        if (process.env.GEMINI_API_KEY !== "fixture-gemini-key" ||
            process.env.GOOGLE_GEMINI_BASE_URL !== "http://127.0.0.1:7777") process.exit(7);
        write(id, {sessions: [{sessionId: "${sessionA}", cwd: "/project/alpha"}]});
      `);
      await expect(
        listAntigravitySessionFolderMetadata({
          ...options,
          env: {
            ...process.env,
            GEMINI_API_KEY: "fixture-gemini-key",
            GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:7777",
            MEMORY_API_TOKEN: "synthetic-do-not-forward"
          }
        })
      ).resolves.toEqual(new Map([[sessionA, { cwd: "/project/alpha" }]]));
    });

    it("rejects a repeated cursor rather than treating incomplete metadata as authoritative", async () => {
      const options = await fakeAgy(
        'write(id, {sessions: [], nextCursor: "same-page"});'
      );
      await expect(
        listAntigravitySessionFolderMetadata(options)
      ).rejects.toThrow("antigravity_session_list_page_limit");
    });

    it("rejects an ACP response that does not establish session Folders", async () => {
      const options = await fakeAgy('write(id, {unexpected: "payload"});');
      await expect(
        listAntigravitySessionFolderMetadata(options)
      ).rejects.toThrow("antigravity_session_list_invalid_response");
    });

    it("bounds a hung session list", async () => {
      const options = await fakeAgy("// No response");
      await expect(
        listAntigravitySessionFolderMetadata({ ...options, timeoutMs: 150 })
      ).rejects.toThrow("antigravity_session_list_timed_out");
    });
  }
);
