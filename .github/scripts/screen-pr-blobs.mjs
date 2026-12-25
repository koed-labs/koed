import { execFileSync } from "node:child_process";
import console from "node:console";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const [repo, base, head, output] = process.argv.slice(2);
const oid = /^[a-f0-9]{40}$/;
if (!repo || !output || !oid.test(base) || !oid.test(head)) {
  throw new Error(
    "Expected repository, base SHA, head SHA, and output directory"
  );
}
const git = (...args) =>
  execFileSync("git", ["--git-dir", repo, ...args], {
    maxBuffer: 8 * 1024 * 1024
  });
const mergeBases = git("merge-base", "--all", base, head)
  .toString()
  .trim()
  .split("\n");
if (mergeBases.length !== 1 || !oid.test(mergeBases[0]))
  throw new Error("Expected one merge base");
const [mergeBase] = mergeBases;
console.log(`Base ${base}; merge base ${mergeBase}; head ${head}`);
const entries = git(
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--raw",
  "--no-abbrev",
  "-z",
  mergeBase,
  head
)
  .toString()
  .split("\0");
const safe = (value) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/gu,
    (c) => `\\u{${c.codePointAt(0).toString(16)}}`
  );
const headDir = join(output, "head");
mkdirSync(headDir, { recursive: true });
let total = 0;
let skipped = 0;
for (let i = 0; i < entries.length - 1; i += 2) {
  const [, newMode, , newBlob, status] = entries[i].slice(1).split(" ");
  const path = entries[i + 1];
  const suffix =
    path.match(/\.(?:[cm]?[jt]sx?|sh|bash|json|ya?ml|md)$/u)?.[0] ?? "";
  const name = `${i / 2 + 1}${suffix}`;
  console.log(`Inventory ${name} ${entries[i]} ${safe(path)}`);
  if (
    /[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u.test(path)
  ) {
    console.log(
      `Advisory: invisible or directional character in path ${safe(path)}`
    );
  }
  if (status === "D") continue;
  if (!["100644", "100755"].includes(newMode) || !oid.test(newBlob)) {
    console.log(`Not scanned: non-regular entry ${safe(path)}`);
    skipped++;
    continue;
  }
  const size = i / 2 < 1000 ? Number(git("cat-file", "-s", newBlob)) : Infinity;
  if (size > 1024 * 1024 || total + size > 32 * 1024 * 1024) {
    console.log(`Not scanned: screening budget exceeded for ${safe(path)}`);
    skipped++;
    continue;
  }
  const blob = git("cat-file", "blob", newBlob);
  total += blob.length;
  if (
    /[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u.test(
      blob.toString()
    )
  ) {
    console.log(
      `Advisory: invisible or directional character in ${safe(path)}`
    );
  }
  writeFileSync(join(headDir, name), blob, { flag: "wx", mode: 0o644 });
}
writeFileSync(join(output, "skipped"), `${skipped}\n`, {
  flag: "wx",
  mode: 0o644
});
console.log(
  `Screening coverage: ${skipped} changed head entries not exported; deleted entries are inventory only.`
);
