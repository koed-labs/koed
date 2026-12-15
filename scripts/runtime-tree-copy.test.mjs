import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import test from "node:test";
import {
  copyRuntimeTree,
  copyWindowsRuntimeTree
} from "../packages/koed-server/src/runtime-tree-copy.mjs";

const fixture = () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "koed-copy-"));
  const source = join(root, "source");
  mkdirSync(join(source, "nested"), { recursive: true });
  writeFileSync(join(source, "nested", "file.txt"), "fixture");
  return { root, source };
};

test("copies a tree to the exact Unicode destination", () => {
  const { root, source } = fixture();
  try {
    const target = join(root, "\u96ea", "runtime");
    mkdirSync(join(root, "\u96ea"));
    writeFileSync(join(source, "nested", "\u96ea.txt"), "unicode");
    (process.platform === "win32" ? copyRuntimeTree : copyWindowsRuntimeTree)(
      source,
      target,
      { preserveTimestamps: true }
    );
    assert.equal(
      readFileSync(join(target, "nested", "file.txt"), "utf8"),
      "fixture"
    );
    assert.equal(
      readFileSync(join(target, "nested", "\u96ea.txt"), "utf8"),
      "unicode"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not overwrite an existing file or copy into its source", () => {
  const { root, source } = fixture();
  try {
    const target = join(root, "destination");
    mkdirSync(join(target, "nested"), { recursive: true });
    writeFileSync(join(target, "nested", "file.txt"), "existing");
    assert.throws(() => copyWindowsRuntimeTree(source, target), /EEXIST/);
    assert.equal(
      readFileSync(join(target, "nested", "file.txt"), "utf8"),
      "existing"
    );
    assert.throws(
      () =>
        copyWindowsRuntimeTree(source, join(source, "nested", "destination")),
      /overlaps/
    );
    writeFileSync(join(root, "sentinel.txt"), "untouched");
    assert.throws(() => copyWindowsRuntimeTree(source, root), /overlaps/);
    assert.equal(readFileSync(join(root, "sentinel.txt"), "utf8"), "untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects case-ambiguous existing destination names", () => {
  const { root, source } = fixture();
  try {
    const target = join(root, "destination");
    mkdirSync(join(target, "NESTED"), { recursive: true });
    assert.throws(() => copyWindowsRuntimeTree(source, target), /ambiguous/);
    assert.equal(existsSync(join(target, "NESTED", "file.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects directory links in the source and destination ancestry", () => {
  const { root, source } = fixture();
  try {
    const sourceLink = join(source, "link");
    symlinkSync(join(source, "nested"), sourceLink, "junction");
    assert.throws(
      () => copyWindowsRuntimeTree(source, join(root, "target")),
      /links or special/
    );
    const parentLink = join(root, "parent-link");
    symlinkSync(join(source, "nested"), parentLink, "junction");
    assert.throws(
      () => copyWindowsRuntimeTree(source, join(parentLink, "target")),
      /parent is not a directory/
    );
    assert.equal(existsSync(join(source, "nested", "target")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "rejects special files in the source",
  { skip: process.platform === "win32" },
  () => {
    const { root, source } = fixture();
    try {
      const result = spawnSync("mkfifo", [join(source, "fifo")]);
      assert.equal(result.status, 0);
      assert.throws(
        () => copyWindowsRuntimeTree(source, join(root, "target")),
        /links or special/
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "preserves POSIX symlinks in the existing copy path",
  { skip: process.platform === "win32" },
  () => {
    const { root, source } = fixture();
    try {
      symlinkSync("nested/file.txt", join(source, "link"));
      copyRuntimeTree(source, join(root, "target"), { verbatimSymlinks: true });
      assert.equal(
        readFileSync(join(root, "target", "link"), "utf8"),
        "fixture"
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
