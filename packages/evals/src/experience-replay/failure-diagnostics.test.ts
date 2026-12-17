import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  failureDiagnostic,
  persistFailureDiagnostic,
  rememberFailureDiagnostic,
  renderFailureDiagnostic,
  withFailurePreservingCleanup
} from "./failure-diagnostics.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("private failure diagnostics", () => {
  it("retains nested PostgreSQL and cleanup codes without diagnostic data or unknown prose", () => {
    const pg = Object.assign(new Error("out of memory"), {
      code: "53200",
      detail: "private source content",
      query: "select private_value",
      parameters: ["secret"],
      password: "secret"
    });
    const cleanup = Object.assign(
      new Error("postgresql://user:secret@host/db Bearer cmt_secret"),
      { code: "ECONNRESET" }
    );
    const error = new AggregateError(
      [pg, cleanup],
      "Experience Replay execution and cleanup failed",
      { cause: pg }
    );
    expect(failureDiagnostic(error)).toEqual({
      type: "error",
      name: "AggregateError",
      message: "Experience Replay execution and cleanup failed",
      cause: {
        type: "error",
        name: "Error",
        message: "out of memory",
        code: "53200"
      },
      errors: [
        { type: "circular" },
        {
          type: "error",
          name: "Error",
          message: "[redacted]",
          code: "ECONNRESET"
        }
      ]
    });
    const rendered = renderFailureDiagnostic(error);
    expect(rendered).toContain("code=53200");
    expect(rendered).toContain("code=ECONNRESET");
    expect(rendered).not.toMatch(/secret|private|select|postgresql|Bearer/u);
  });

  it("bounds cyclic and deep aggregate trees and ignores accessors", () => {
    const error = new Error("untrusted prose");
    Object.defineProperty(error, "cause", { value: error });
    expect(failureDiagnostic(error).cause).toEqual({ type: "circular" });
    const getter = vi.fn(() => "password");
    Object.defineProperty(error, "code", { get: getter });
    failureDiagnostic(error);
    expect(getter).not.toHaveBeenCalled();
    let deep: Error = new Error("leaf");
    for (let index = 0; index < 100; index += 1)
      deep = new AggregateError(
        Array.from({ length: 20 }, () => deep),
        "private prose",
        { cause: deep }
      );
    const serialized = JSON.stringify(failureDiagnostic(deep));
    expect(serialized.length).toBeLessThan(16_384);
    expect(serialized).toContain('"type":"truncated"');
    expect(renderFailureDiagnostic(deep).length).toBeLessThanOrEqual(2048);
  });

  it("persists private evidence and renders only a validated relative reference", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "koed-failure-diagnostic-")
    );
    roots.push(root);
    const artifact = "diagnostics/failures/attempt-000001.json";
    const error = Object.assign(new Error("private arbitrary error"), {
      code: "53200"
    });
    const value = { primary: failureDiagnostic(error) };
    await persistFailureDiagnostic(root, artifact, value);
    expect((await stat(path.join(root, artifact))).mode & 0o777).toBe(0o600);
    expect(
      JSON.parse(await readFile(path.join(root, artifact), "utf8"))
    ).toEqual(value);
    rememberFailureDiagnostic(error, artifact);
    expect(renderFailureDiagnostic(error)).toContain("diagnostics=" + artifact);
    rememberFailureDiagnostic(error, "/private/secret");
    expect(renderFailureDiagnostic(error)).not.toContain("/private/secret");
  });

  it("preserves operation and cleanup failures and their diagnostic reference", async () => {
    const primary = Object.assign(new Error("out of memory"), {
      code: "53200"
    });
    const cleanup = new Error("Local product cleanup failed");
    rememberFailureDiagnostic(
      primary,
      "diagnostics/failures/attempt-000002.json"
    );
    const failure = await withFailurePreservingCleanup(
      async () => {
        throw primary;
      },
      async () => {
        throw cleanup;
      }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      cause: primary,
      errors: [primary, cleanup]
    });
    expect(renderFailureDiagnostic(failure)).toContain("code=53200");
    expect(renderFailureDiagnostic(failure)).toContain(
      "diagnostics=diagnostics/failures/attempt-000002.json"
    );
    const close = vi.fn(async () => undefined);
    await expect(
      withFailurePreservingCleanup(async () => {
        throw primary;
      }, close)
    ).rejects.toBe(primary);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(
      withFailurePreservingCleanup(
        async () => "completed",
        async () => {
          throw cleanup;
        }
      )
    ).rejects.toBe(cleanup);
    await expect(
      withFailurePreservingCleanup(async () => "completed", close)
    ).resolves.toBe("completed");
  });
});
