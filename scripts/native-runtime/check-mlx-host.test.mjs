import { release } from "node:os";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

test("assembly refuses an ambiguous signing identity before reading any assets", () => {
  for (const identity of ["-", "Developer ID Application", ""]) {
    const result = spawnSync(
      process.execPath,
      [
        resolve(import.meta.dirname, "assemble-macos-mlx.mjs"),
        "--build-dir",
        ".",
        "--out-dir",
        ".",
        "--postgres-source",
        ".",
        "--version",
        "1.9.0",
        "--swift-sign-identity",
        identity
      ],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /certificate fingerprint/);
  }
});

test(
  "portable Mac check rejects a substituted model or archive before extraction",
  {
    skip:
      process.platform !== "darwin" ||
      process.arch !== "arm64" ||
      Number(release().split(".")[0]) < 25
  },
  (t) => {
    mkdirSync("scratch", { recursive: true });
    const kit = mkdtempSync(resolve("scratch", "mh-"));
    t.after(() => rmSync(kit, { recursive: true, force: true }));
    const script = resolve(kit, "check-mlx-host.sh");
    copyFileSync(resolve(import.meta.dirname, "check-mlx-host.sh"), script);
    const model = ["config.json", "tokenizer.json", "model.safetensors"].map(
      (name) => {
        writeFileSync(resolve(kit, name), name);
        return {
          name,
          sha256: createHash("sha256").update(name).digest("hex")
        };
      }
    );
    writeFileSync(resolve(kit, "runtime.tar.gz"), "invalid archive");
    writeFileSync(
      resolve(kit, "pins.json"),
      JSON.stringify({ model, archive: "0".repeat(64) })
    );
    for (const target of ["runtime.tar.gz", "tokenizer.json"]) {
      if (target === "tokenizer.json")
        writeFileSync(resolve(kit, target), "changed");
      const result = spawnSync("/bin/bash", [script, kit, "--rehearsal"], {
        encoding: "utf8"
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Digest mismatch/);
      assert(result.stderr.trim().endsWith(target));
      assert(!readdirSync(kit).some((name) => name.startsWith("test.")));
    }
  }
);
