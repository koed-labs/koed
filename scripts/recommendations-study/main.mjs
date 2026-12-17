import fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import {
  snapshot,
  localHome,
  check,
  checkStorage,
  StudyError
} from "./snapshot.mjs";
import { study } from "./study.mjs";
import { aggregate } from "./comparison.mjs";
import { questionnaire } from "./questionnaire.mjs";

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
function exportReport(dir, data) {
  const report = aggregate(data.cards, data.usage, data.hasBaseline);
  report.scope =
    data.localOnly === true ? "selected projects" : "one comparison project";
  save(dir, "anonymous.json", report);
}
function writeReview(dir, result, localOnly) {
  result.localOnly = localOnly;
  result.version = 2;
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
  exportReport(dir, result);
}
async function rate(dir) {
  checkStorage(dir);
  const input = join(dir, "study.private.json");
  check(
    fs.existsSync(input),
    "Use --rate with the results folder printed by the study."
  );
  const data = JSON.parse(fs.readFileSync(input, "utf8"));
  check(
    data.version === 2,
    "Use the study package that created these results to rate them."
  );
  const saveProgress = () => {
    save(dir, "study.private.json", data);
    exportReport(dir, data);
  };
  await questionnaire(data, askLine, saveProgress);
  // Regenerate a missing or stale export after an interrupted write.
  exportReport(dir, data);
  const count = data.cards.filter((card) => card.rating !== undefined).length;
  console.log(count, "of", data.cards.length, "rated.");
  if (count < data.cards.length)
    console.log("Run the same rating command to finish skipped suggestions.");
  console.log(
    "Check this file before sharing it. Keep all other results private."
  );
  console.log(join(dir, "anonymous.json"));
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
    console.log(`Koed recommendations study v2 · ${process.platform === "linux" ? "Linux / WSL 2 x64" : "macOS arm64"}
  ./koed-recommendations-study [--koed-home PATH] [--output NEW_FOLDER] [--local-only]
  ./koed-recommendations-study --rate RESULTS_FOLDER
  --project UUID        limit scope to a named Project (repeatable)
  --until ISO_UTC       exclusive end of the 90-day window
  --exclude-session ID  omit a known research Conversation on the copy only
Optional · Privately list up to five repeated requests before seeing suggestions.
Default home is KOED_HOME or ~/.koed. Two optional Codex calls require separate confirmations.
Only anonymous.json is intended for sharing. The tool never uploads results.`);
    return;
  }
  if (process.platform === "linux") {
    check(process.getuid() !== 0, "Run as your usual Koed user, without sudo.");
    checkStorage(import.meta.dirname);
    const [major, minor] = (
      process.report.getReport().header.glibcVersionRuntime ?? ""
    )
      .split(".")
      .map(Number);
    check(
      process.arch === "x64" && (major > 2 || (major === 2 && minor >= 35)),
      "Use Linux x86-64 with glibc 2.35 or newer."
    );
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
  checkStorage(resolve(out, ".."));
  const dest = join(fs.realpathSync(resolve(out, "..")), out.split("/").at(-1));
  check(
    !fs.existsSync(out) && !dest.startsWith(source.root + "/"),
    "Choose a new output folder outside KOED_HOME."
  );
  fs.mkdirSync(out, { mode: 0o700 });
  console.log("Private results:", out);
  console.log(
    "Before seeing suggestions, privately list up to five requests you repeat or frustrations you encounter. This is optional. Keep the list to yourself."
  );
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
  writeReview(out, result, localOnly);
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
  console.log("Study complete.", result.cards.length, "distinct suggestions.");
  if (result.cards.length) {
    console.log("Rate privately with this command from the package folder.");
    console.log(
      "./koed-recommendations-study --rate '" +
        out.replaceAll("'", "'\\''") +
        "'"
    );
    console.log(
      "Keep the methods hidden until you finish rating. Only share anonymous.json."
    );
  } else {
    console.log(
      "No ratings needed. You can still share anonymous.json after checking it."
    );
  }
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
