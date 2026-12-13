import { describe, expect, it } from "vitest";
import {
  reopenWindowsDevelopmentServer,
  windowsDevelopmentRequest
} from "./windows-development.js";

describe("Windows source profile selection", () => {
  it("distinguishes deliberate creation from reopen", () => {
    expect(windowsDevelopmentRequest("fresh:work-2")).toEqual({
      kind: "fresh-independent",
      slot: "work-2"
    });
    expect(windowsDevelopmentRequest("reopen:work-2")).toEqual({
      kind: "reopen-independent",
      slot: "work-2"
    });
  });

  it.each([
    "",
    "fresh:",
    "new:dev",
    "fresh:../work",
    "reopen:a:b",
    "fresh:UNVERIFIED",
    "reopen:" + "a".repeat(33)
  ])("rejects an ambiguous selection: %s", (value) => {
    expect(() => windowsDevelopmentRequest(value)).toThrow("unavailable");
  });

  it("requires a specific existing home for a server process", () => {
    expect(() =>
      reopenWindowsDevelopmentServer("fresh:dev", "C:\\dev")
    ).toThrow("unavailable");
    expect(() =>
      reopenWindowsDevelopmentServer("reopen:dev", undefined)
    ).toThrow("unavailable");
  });
});
