import fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { snapshot, localHome, check, StudyError } from "./snapshot.mjs";
import { study } from "./study.mjs";
import { ratings, aggregate } from "./comparison.mjs";

process.umask(0o077);
const controller = new AbortController();
const { signal } = controller;
const cancel = () => controller.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
let terminal;
async function askLine(message) {
  check(
    process.stdin.isTTY,
    "Semantic review and ratings require an interactive terminal. Use --local-only to run offline."
  );
  if (!terminal) {
    terminal = createInterface({
      input: process.stdin,
      output: process.stdout
    });
    terminal.on("SIGINT", cancel);
    terminal.on("close", cancel);
  }
  return (await terminal.question(message, { signal })).trim();
}
function save(dir, name, data) {
  const path = join(dir, name);
  fs.writeFileSync(path + ".new", JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx"
  });
  fs.renameSync(path + ".new", path);
}
function writeReview(dir, result) {
  save(dir, "study.private.json", result);
  const lines = result.cards.map(
    ({ title, proposal, conversations }, i) =>
      "## " +
      (i + 1) +
      ". " +
      title +
      "\n\n" +
      proposal +
      "\n\nSupported by " +
      conversations +
      " Conversations."
  );
  fs.writeFileSync(
    join(dir, "Review.md"),
    [
      "# Private recommendation review",
      "These are suggestions for you to rate. No changes have been made.",
      ...lines,
      result.cards.length
        ? "Use the study command with --rate and this directory to record ratings."
        : "No suggestions met the evidence requirements."
    ].join("\n\n") + "\n",
    { flag: "wx" }
  );
  save(dir, "anonymous.json", aggregate(result.cards, result.usage));
}
async function rate(dir) {
  const data = JSON.parse(
    fs.readFileSync(join(dir, "study.private.json"), "utf8")
  );
  const yes = async (q) => (await askLine(q + " [y/N] ")).toLowerCase() === "y";
  for (const [i, x] of data.cards.entries()) {
    if (x.rating !== undefined) continue;
    console.log(
      "\n" +
        (i + 1) +
        " / " +
        data.cards.length +
        "    " +
        x.title +
        "\n" +
        x.proposal
    );
    console.log(ratings.map((r, j) => j + 1 + " " + r).join("   "));
    const n = await askLine("Rating 1–5 (Enter to skip): ");
    if (!n) continue;
    check(/^[1-5]$/.test(n), "Invalid rating. Run --rate again to resume.");
    x.comfortable = await yes(
      "Comfortable receiving this suggestion proactively?"
    );
    x.baseline = await yes("Was this on your list before the study?");
    x.rating = Number(n) - 1;
    save(dir, "study.private.json", data);
    save(dir, "anonymous.json", aggregate(data.cards, data.usage));
  }
  console.log(
    "Ratings saved locally. Only anonymous.json is intended for sharing."
  );
}
async function main() {
  const { values: v } = parseArgs({
    options: {
      help: { type: "boolean" },
      "koed-home": { type: "string" },
      output: { type: "string" },
      until: { type: "string" },
      project: { type: "string", multiple: true },
      "local-only": { type: "boolean" },
      rate: { type: "string" },
      "exclude-session": { type: "string" }
    }
  });
  if (v.help) {
    console.log(`Koed recommendations study · macOS arm64
  ./koed-recommendations-study [--koed-home PATH] [--output NEW_FOLDER] [--local-only]
  ./koed-recommendations-study --rate RESULTS_FOLDER
  --project UUID        limit scope to a named Project (repeatable)
  --until ISO_UTC       exclusive end of the 90-day window
  --exclude-session ID  omit a known research Conversation on the copy only
Write a private list of expected habits before reviewing suggestions.
Default home is KOED_HOME or ~/.koed. Two optional Codex calls require separate confirmations.
Only anonymous.json is intended for sharing. The tool never uploads results.`);
    return;
  }
  if (v.rate) {
    await rate(resolve(v.rate));
    return;
  }
  check(
    !v["exclude-session"] ||
      /^[a-zA-Z0-9_.-]{1,160}$/.test(v["exclude-session"]),
    "Invalid exclusion."
  );
  const localOnly = !!v["local-only"] || !process.stdin.isTTY;
  const until = v.until ? new Date(v.until) : new Date();
  check(
    Number.isFinite(+until) &&
      +until <= Date.now() &&
      (!v.until || v.until.endsWith("Z")),
    "Provide an ISO UTC window end in the past."
  );
  const path =
    v["koed-home"] ?? process.env.KOED_HOME ?? join(homedir(), ".koed");
  check(path.trim().length > 0, "Choose an existing Koed home.");
  const source = localHome(path.replace(/^~(?=\/|$)/, homedir()));
  const out = resolve(v.output ?? join(homedir(), "Koed-study-" + Date.now()));
  const dest = join(fs.realpathSync(resolve(out, "..")), out.split("/").at(-1));
  check(
    !fs.existsSync(out) && !dest.startsWith(source.root + "/"),
    "Choose a new output folder outside KOED_HOME."
  );
  fs.mkdirSync(out, { mode: 0o700 });
  console.log("Private results:", out);
  if (localOnly) console.log("Local only. No model calls.");
  const result = await snapshot(source, signal, (pool, guard, dir, mode) =>
    study({
      source,
      pool,
      guard,
      dir,
      mode,
      until,
      projects: v.project ?? [],
      exclude: v["exclude-session"],
      signal,
      localOnly,
      ask: async (name, n, t, word) =>
        (await askLine(
          name +
            " · " +
            n +
            " requests · estimated " +
            t +
            " input tokens. Type " +
            word +
            " to send once or press Enter to skip: "
        )) === word,
      journal: (usage) => save(out, "usage.private.json", usage)
    })
  );
  writeReview(out, result);
  for (const [key, value] of Object.entries(result.usage))
    if (
      ["unknown", "rejected", "withheld", "unavailable"].includes(value.status)
    )
      console.warn(
        key,
        "was",
        value.status,
        "— check usage before considering another run."
      );
  console.log(
    "Study complete.",
    result.cards.length,
    "distinct suggestions. Read Review.md or use --rate. Check study.private.json for method status after rating."
  );
}
try {
  await main();
} catch (error) {
  console.error(
    signal.aborted
      ? "Study interrupted. Check the usage file before starting another run."
      : error instanceof StudyError
        ? error.message
        : "Study failed. Check the Koed home, local credentials, PostgreSQL version, standalone deployment and disk space."
  );
  process.exitCode = 1;
} finally {
  terminal?.close();
}
