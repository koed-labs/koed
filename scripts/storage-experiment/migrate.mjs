import assert from "node:assert/strict";
import {
  cpSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  realpathSync
} from "node:fs";
import { join, resolve } from "node:path";
import {
  runDbMigrations,
  waitForCurrentDbMigrations
} from "../../packages/db/dist/index.js";

const overlay = join(import.meta.dirname, "drizzle");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, data) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
export function migrationFolder(dir) {
  assert.match(dir, /^\/tmp\/koed-space\.[a-zA-Z0-9]+$/);
  assert.equal(realpathSync(dir), dir);
  const folder = join(dir, "migrations");
  cpSync(resolve(import.meta.dirname, "../../packages/db/drizzle"), folder, {
    recursive: true,
    force: false,
    errorOnExist: true
  });
  const { entry, snapshot } = read(join(overlay, "overlay.json"));
  const meta = join(folder, "meta");
  const journal = read(join(meta, "_journal.json"));
  assert.equal(journal.entries.length, entry.idx);
  const previous = journal.entries.at(-1);
  assert.ok(previous.when < entry.when);
  const file = (idx) =>
    join(meta, String(idx).padStart(4, "0") + "_snapshot.json");
  const base = read(file(previous.idx));
  assert.equal(base.id, snapshot.prevId);
  // Drizzle custom SQL snapshots inherit the model unchanged. Store only
  // the generated IDs instead of duplicating the entire previous snapshot.
  write(file(entry.idx), { ...base, ...snapshot });
  journal.entries.push(entry);
  write(join(meta, "_journal.json"), journal);
  const sql = entry.tag + ".sql";
  copyFileSync(join(overlay, sql), join(folder, sql));
  return folder;
}

export async function migrate(pool, dir) {
  const options = { migrationsFolder: join(dir, "migrations") };
  await runDbMigrations(pool, options);
  await waitForCurrentDbMigrations(pool, options);
}
