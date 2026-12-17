import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxCopy, validateLinuxStorage } from "./snapshot.mjs";

test("WSL storage excludes Windows drives and redirected 9P mounts", () => {
  validateLinuxStorage("/home/user/Koed Study", 0xef53);
  for (const path of ["/mnt/c", "/mnt/D/results", "/mnt/z/Koed Study"]) {
    assert.throws(() => validateLinuxStorage(path, 0xef53), /native Linux/);
  }
  for (const type of [0x01021997, 0x5346544e, 0x4d44, 0x2011bab0])
    assert.throws(
      () => validateLinuxStorage("/home/example", type),
      /native Linux/
    );
});

test("Linux snapshots copy private files independently, check space, and reject links", async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "koed-copy-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = join(root, "source");
  const dst = join(root, "copy");
  const name = "global/pg_control";
  fs.mkdirSync(join(src, "global"), { recursive: true });
  fs.writeFileSync(join(src, name), "test");
  const checks = [];
  await linuxCopy(src, dst, (size) => checks.push(size));
  assert(checks.includes(4));
  assert.equal(fs.statSync(dst).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(join(dst, name), "utf8"), "test");
  fs.writeFileSync(join(dst, name), "changed");
  assert.equal(fs.readFileSync(join(src, name), "utf8"), "test");
  const blocked = join(root, "blocked");
  await assert.rejects(
    linuxCopy(src, blocked, (size) => {
      if (size) throw Error("insufficient space");
    }),
    /insufficient space/
  );
  assert.equal(fs.existsSync(join(blocked, name)), false);
  fs.symlinkSync(dst, join(src, "link"));
  await assert.rejects(
    linuxCopy(src, join(root, "links"), () => {}),
    /link/
  );
});
