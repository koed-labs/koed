import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ComponentManifest } from "./component-contract.js";
import {
  verifyWindowsComponentTree,
  type WindowsComponentTreeBinding
} from "./windows-component-tree-internal.js";

const digest = createHash("sha256").update("synthetic").digest();
const manifest = (): ComponentManifest => ({
  schemaVersion: 1,
  productVersion: "0.8.1",
  component: "base",
  target: { platform: "windows", architecture: "x64" },
  runtimes: [],
  archive: { name: "synthetic", bytes: 1, sha256: "0".repeat(64) },
  requiredFiles: ["file.bin"],
  files: [{ path: "file.bin", sha256: digest.toString("hex") }]
});
function fixture() {
  let active = 0;
  const binding: WindowsComponentTreeBinding = {
    openRoot() {
      active++;
      return {};
    },
    openChild() {
      throw new Error("unexpected child");
    },
    listChildren() {
      return [{ name: "file.bin", shortName: "FILE~1.BIN", directory: false }];
    },
    hashChild() {
      return { hash: digest, size: 9 };
    },
    close() {
      active--;
    }
  };
  return { binding, active: () => active };
}

describe("Windows component tree", () => {
  it("checks exact files and closes the held root", () => {
    const f = fixture();
    verifyWindowsComponentTree({
      binding: f.binding,
      root: "synthetic",
      manifest: manifest()
    });
    expect(f.active()).toBe(0);
  });
  it("rejects short-name collisions, invalid paths and unexpected hashes", () => {
    const f = fixture();
    f.binding.listChildren = () => [
      { name: "file.bin", shortName: "OTHER", directory: false },
      { name: "other", shortName: "", directory: false }
    ];
    expect(() =>
      verifyWindowsComponentTree({
        binding: f.binding,
        root: "synthetic",
        manifest: manifest()
      })
    ).toThrow(/short alias/);
    expect(f.active()).toBe(0);
    const next = fixture();
    expect(() =>
      verifyWindowsComponentTree({
        binding: next.binding,
        root: "synthetic",
        manifest: {
          ...manifest(),
          files: [{ path: "con .txt", sha256: "0".repeat(64) }]
        }
      })
    ).toThrow();
    expect(() =>
      verifyWindowsComponentTree({
        binding: next.binding,
        root: "synthetic",
        manifest: {
          ...manifest(),
          files: [{ path: "file.bin", sha256: "0".repeat(64) }]
        }
      })
    ).toThrow(/hash/);
    expect(next.active()).toBe(0);
  });
  it("keeps operation and cleanup failures", () => {
    const f = fixture();
    f.binding.hashChild = () => {
      throw new Error("operation");
    };
    f.binding.close = () => {
      throw new Error("cleanup");
    };
    expect(() =>
      verifyWindowsComponentTree({
        binding: f.binding,
        root: "synthetic",
        manifest: manifest()
      })
    ).toThrow(AggregateError);
    try {
      verifyWindowsComponentTree({
        binding: f.binding,
        root: "synthetic",
        manifest: manifest()
      });
    } catch (error) {
      expect(
        (error as AggregateError).errors.map((value: Error) => value.message)
      ).toEqual(["operation", "cleanup"]);
    }
  });
});
