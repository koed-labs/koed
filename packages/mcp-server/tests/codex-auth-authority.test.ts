import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { projectCodexAuthAuthority } from "../src/codex-auth-authority.js";

describe("leased Codex authority projection", () => {
  it("persists native truncate/write refresh through a fresh role-home link", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-authority-test-"));
    try {
      const authority = path.join(root, "authority.json");
      const role = path.join(root, "role");
      fs.mkdirSync(role, { mode: 0o700 });
      fs.writeFileSync(
        authority,
        JSON.stringify({ syntheticRefresh: "old-long-value" }),
        { mode: 0o600 }
      );
      projectCodexAuthAuthority(authority, role);
      const projected = path.join(role, "auth.json");
      expect(fs.lstatSync(projected).isSymbolicLink()).toBe(true);
      // Mirrors the pinned native OpenOptions truncate/write/create operation.
      const file = fs.openSync(projected, "w", 0o600);
      fs.writeSync(file, JSON.stringify({ syntheticRefresh: "new" }));
      fs.fsyncSync(file);
      fs.closeSync(file);
      expect(JSON.parse(fs.readFileSync(authority, "utf8"))).toEqual({
        syntheticRefresh: "new"
      });
      fs.rmSync(role, { recursive: true });
      expect(JSON.parse(fs.readFileSync(authority, "utf8"))).toEqual({
        syntheticRefresh: "new"
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
