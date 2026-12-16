// Run only with disposable, generated transcripts. Never accept an external DB.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  readdirSync
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createDbPool } from "../../packages/db/dist/index.js";
import { migrate, migrationFolder } from "./migrate.mjs";
import { buildCodecs } from "./build.mjs";
import { compare } from "./compare.mjs";

const dir = mkdtempSync("/tmp/koed-space.");
const pg = join(dir, "pg");
const env = {
  PATH: process.env.PATH,
  HOME: dir,
  KOED_HOME: join(dir, "home"),
  KOED_DEPLOYMENT_PROFILE: "developer",
  LANG: "C"
};
const exec = (bin, args) =>
  execFileSync(bin, args, {
    cwd: dir,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"]
  });
const connect = (name) =>
  createDbPool({
    connectionString:
      "postgresql://lab@localhost:56482/" +
      name +
      "?host=" +
      encodeURIComponent(dir)
  });
const trial = (name) => {
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, "trial.mjs"), dir, name],
    { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"] }
  );
  return JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
};
let started = false;
try {
  assert.match(exec("pg_config", ["--version"]), /^PostgreSQL 17\./);
  exec("initdb", [
    "-D",
    pg,
    "-U",
    "lab",
    "--locale=C",
    "-E",
    "UTF8",
    "--auth-local=trust",
    "--auth-host=reject"
  ]);
  exec("pg_ctl", [
    "-D",
    pg,
    "-l",
    join(dir, "postgres.log"),
    "-o",
    "-k " + dir + " -h '' -p 56482",
    "-w",
    "start"
  ]);
  started = true;
  migrationFolder(dir);
  exec(
    join(
      import.meta.dirname,
      "../../packages/db/node_modules/.bin/drizzle-kit"
    ),
    ["check", "--dialect", "postgresql", "--out", "./migrations"]
  );
  const plain = trial("stock_plain");
  const training = connect("stock_plain");
  try {
    await assert.rejects(migrate(training, dir), (error) =>
      (error.cause ?? error).message.includes(
        "Expected an empty private storage experiment"
      )
    );
    const ledger = await training.query(
      "select count(*)::int as n from drizzle.__drizzle_migrations"
    );
    assert.equal(ledger.rows[0].n, 7);
    await buildCodecs(dir, training);
  } finally {
    await training.end();
  }
  const libraries = readdirSync(dir)
    .filter((f) => f.endsWith(".so"))
    .reduce((n, f) => n + statSync(join(dir, f)).blocks * 512, 0);
  for (const mode of ["plain", "encrypted"]) {
    const stock = mode === "plain" ? plain : trial("stock_encrypted");
    const candidate = trial("compact_" + mode);
    assert.equal(stock.input, candidate.input);
    assert.deepEqual(stock.counts, candidate.counts);
    assert.equal(stock.content, candidate.content);
    const pools = [connect(stock.name), connect(candidate.name)];
    try {
      await compare(pools, mode === "encrypted");
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
    const bytes = (s) => s.db + s.external;
    const metrics = (t) => {
      const [empty, , lcm, end] = t.stages;
      const settled = bytes(end) - bytes(empty);
      const setup =
        bytes(empty) - bytes(stock.stages[0]) + (t === stock ? 0 : libraries);
      return {
        name: t.name,
        settled,
        setup,
        preVector: +((bytes(lcm) - bytes(empty)) / t.input).toFixed(2),
        ratio: +(settled / t.input).toFixed(2),
        includingSetup: +((settled + setup) / t.input).toFixed(2),
        wal: end.walGenerated,
        foregroundMs: Math.round(t.foregroundMs),
        readyMs: Math.round(t.readyMs),
        journalMs: +t.journalMs.toFixed(2),
        ...(t.batchReadMs ? { batchMs: +t.batchReadMs.toFixed(2) } : {})
      };
    };
    console.log({
      input: stock.input,
      counts: stock.counts,
      ...(candidate.linkedItems
        ? { linkedItems: candidate.linkedItems }
        : {
            sharedBodies: candidate.sharedBodies,
            references: candidate.references
          })
    });
    console.table([metrics(stock), metrics(candidate)]);
  }
} finally {
  if (started) exec("pg_ctl", ["-D", pg, "-m", "fast", "-w", "stop"]);
  rmSync(dir, { recursive: true });
}
