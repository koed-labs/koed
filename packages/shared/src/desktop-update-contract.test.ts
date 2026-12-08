import { describe, expect, it } from "vitest";
import {
  desktopUpdateRequestSchema,
  desktopUpdateStateSchema
} from "./desktop-update-contract.js";

describe("desktop update contract", () => {
  it("accepts only fixed update commands", () => {
    for (const operation of [
      "get_state",
      "check",
      "open_release",
      "download",
      "install"
    ]) {
      expect(desktopUpdateRequestSchema.safeParse({ operation }).success).toBe(
        true
      );
    }
    for (const request of [
      { operation: "download", url: "https://example.com/Koed.zip" },
      { operation: "install", version: "9.9.9" },
      { operation: "restart" },
      { operation: "check", url: "https://evil.example" },
      { operation: "check", extra: true },
      {}
    ]) {
      expect(desktopUpdateRequestSchema.safeParse(request).success).toBe(false);
    }
  });

  it("only accepts progress for an available in-app release", () => {
    const state = {
      installedVersion: "1.0.0",
      status: "available",
      checkedAt: null,
      release: { version: "1.0.1", summary: "", inApp: true },
      transfer: { phase: "downloading", percent: 47 }
    };
    expect(desktopUpdateStateSchema.safeParse(state).success).toBe(true);
    for (const bad of [
      { ...state, status: "current" },
      { ...state, release: { version: "1.0.1", summary: "" } },
      { ...state, transfer: { phase: "downloading", percent: 120 } },
      {
        ...state,
        transfer: { phase: "ready", percent: 100, path: "/private/update.zip" }
      }
    ])
      expect(desktopUpdateStateSchema.safeParse(bad).success).toBe(false);
  });

  it("requires a release only for available state", () => {
    const release = { version: "0.10.1", summary: "Fixes and improvements" };
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "0.10.0",
        status: "available",
        release,
        checkedAt: "2026-11-06T00:00:00.000Z"
      }).success
    ).toBe(true);
    for (const status of ["idle", "current", "disabled"]) {
      expect(
        desktopUpdateStateSchema.safeParse({
          installedVersion: "0.10.0",
          status,
          release: null,
          checkedAt: null
        }).success
      ).toBe(true);
      expect(
        desktopUpdateStateSchema.safeParse({
          installedVersion: "0.10.0",
          status,
          release,
          checkedAt: null
        }).success
      ).toBe(false);
    }
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "0.10.0",
        status: "available",
        release: null,
        checkedAt: null
      }).success
    ).toBe(false);
  });

  it("rejects checkedAt timestamps with unbounded precision", () => {
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "0.10.0",
        status: "current",
        release: null,
        checkedAt: `2026-11-06T00:00:00.${"0".repeat(100)}Z`
      }).success
    ).toBe(false);
  });

  it("bounds version, release URL, and release notes", () => {
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "0.10.0",
        status: "available",
        checkedAt: null,
        release: { version: "0.10.1", summary: "x".repeat(4_001) }
      }).success
    ).toBe(false);
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "x".repeat(65),
        status: "available",
        checkedAt: null,
        release: { version: "0.10.1", summary: "notes" }
      }).success
    ).toBe(false);
    expect(
      desktopUpdateStateSchema.safeParse({
        installedVersion: "0.10.0",
        status: "available",
        checkedAt: null,
        release: { version: "0.10.1", summary: "x".repeat(4_001) }
      }).success
    ).toBe(false);
  });
});
