import fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { pipeline } from "node:stream/promises";
import pg from "../../packages/db/node_modules/pg/lib/index.js";
import { runDbMigrations } from "../../packages/db/dist/migrate.js";

export class StudyError extends Error {}
export function check(condition, message) {
  if (!condition) throw new StudyError(message);
}
const gib = 1024 ** 3;
const lib = import.meta.dirname;
const binary = (name) => join(lib, "pg", "bin", name);
const env = { LC_ALL: "C", LANG: "C", PATH: "/usr/bin:/bin" };
const read = (path) => fs.readFileSync(path, "utf8");
// WSL exposes Windows drives through DrvFS/9P. Unix ownership and private
// modes cannot be assumed there, even if the files look locally owned.
export function validateLinuxStorage(path, type) {
  check(
    !/^\/mnt\/[a-z](?:\/|$)/i.test(path) &&
      ![0x01021997, 0x5346544e, 0x4d44, 0x2011bab0].includes(type >>> 0),
    "Use a native Linux filesystem for the package, Koed home and results. In WSL use your Linux home directory."
  );
}
export function checkStorage(path) {
  if (process.platform === "linux")
    validateLinuxStorage(fs.realpathSync(path), fs.statfsSync(path).type);
}
export function protectSpace(dir, required = 0) {
  const { bavail, bsize } = fs.statfsSync(dir);
  check(
    bavail * bsize > 15 * gib + required,
    "Insufficient temporary disk space. Leave at least 15 GiB free in addition to the study copy."
  );
}
export function localHome(home) {
  const root = fs.realpathSync(resolve(home));
  checkStorage(root);
  const own = (p) => {
    const stat = fs.lstatSync(p);
    check(
      stat.uid === process.getuid() &&
        !stat.isSymbolicLink() &&
        fs.realpathSync(p) === p,
      "Use a locally owned Koed home without redirected data or credentials."
    );
    return p;
  };
  const data = own(join(root, "data/postgres"));
  checkStorage(data);
  check(
    read(own(join(data, "PG_VERSION"))).trim() === "17",
    "This study requires a Koed PostgreSQL 17 installation."
  );
  const config = (name) =>
    JSON.parse(read(own(join(root, "config", name + ".json"))));
  const keys = config("local-service-secrets"),
    token = config("local-app-credential").apiToken;
  check(
    [keys.API_TOKEN_PEPPER, keys.API_DATA_ENCRYPTION_KEY, token].every(
      (v) => typeof v === "string" && v.length > 0
    ),
    "Missing local credentials. Start Koed normally before using the study."
  );
  return { root, data, keys, token };
}
export function validateTarget(dir, socket, row) {
  check(
    row?.dir === dir &&
      row.local === true &&
      row.db === "koed" &&
      row.socket === socket,
    "Study database identity mismatch. No migrations applied."
  );
}
function stopped(source) {
  check(
    !fs.existsSync(join(source, "postmaster.pid")),
    "The database changed state. Stop Koed fully or leave it running throughout the backup."
  );
  const control = execFileSync(binary("pg_controldata"), [source], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  check(
    /Database cluster state:\s+shut down\s*$/m.test(control),
    "The database has not shut down cleanly. Restart Koed and stop it normally."
  );
  return createHash("sha256")
    .update(fs.readFileSync(join(source, "global/pg_control")))
    .digest("hex");
}
// A reflink is an optimisation only. Budget for an independent full copy on
// ext4 and WSL, including files present in a cleanly stopped cluster.
export async function linuxCopy(source, target, guard) {
  guard();
  fs.mkdirSync(target, { mode: 0o700 });
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name);
    const to = join(target, item.name);
    if (item.isDirectory()) await linuxCopy(from, to, guard);
    else {
      check(item.isFile(), "Refusing to copy a link or special file.");
      guard(fs.lstatSync(from).size);
      await fs.promises.copyFile(
        from,
        to,
        fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL
      );
    }
  }
}
export async function copyStopped(source, target, guard) {
  const original = stopped(source);
  for (const name of ["standby.signal", "recovery.signal", "backup_label"])
    check(
      !fs.existsSync(join(source, name)),
      "Standby and recovery databases are unsupported."
    );
  const validate = (dir) => {
    let bytes = 0;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      check(
        item.isFile() || item.isDirectory(),
        "The database contains links, tablespaces or special files. Use a standard local installation."
      );
      const path = join(dir, item.name);
      if (item.isDirectory()) bytes += validate(path);
      else if (process.platform === "linux") bytes += fs.lstatSync(path).size;
    }
    return bytes;
  };
  const size = validate(source);
  if (process.platform === "linux") {
    guard(size + gib);
    await linuxCopy(source, target, guard);
  } else {
    try {
      execFileSync(join(lib, "clone"), [source, target], {
        env,
        stdio: "ignore"
      });
    } catch {
      throw new StudyError(
        "Snapshot needs APFS on the same volume. Start Koed and retry the online backup instead."
      );
    }
  }
  validate(target);
  check(
    !["standby.signal", "recovery.signal", "backup_label"].some((name) =>
      fs.existsSync(join(target, name))
    ),
    "Unexpected recovery state."
  );
  fs.rmSync(join(target, "postgresql.auto.conf"), { force: true });
  check(
    stopped(source) === original && stopped(target) === original,
    "Database changed during snapshot. Retry after Koed shuts down."
  );
}
const run = (cmd, args, options = {}) => {
  const child = spawn(binary(cmd), args, { env, stdio: "ignore", ...options });
  const done = once(child, "close").then(([code]) =>
    check(
      code === 0,
      cmd + " failed. Check the PostgreSQL version and storage."
    )
  );
  return { child, done };
};
async function runningInfo(source) {
  const pid = read(join(source.data, "postmaster.pid")).split("\n");
  const port = Number(pid[3]);
  check(
    pid[1] === source.data &&
      port > 0 &&
      port < 65536 &&
      pid[7]?.trim() === "ready" &&
      source.keys.POSTGRES_PASSWORD,
    "The local database is not ready. Wait for startup or stop Koed."
  );
  const connection = {
    host: "127.0.0.1",
    port,
    database: "koed",
    user: "koed",
    password: source.keys.POSTGRES_PASSWORD,
    ssl: false,
    connectionTimeoutMillis: 3000,
    options: "-c default_transaction_read_only=on -c statement_timeout=5000"
  };
  const live = new pg.Client(connection);
  try {
    await live.connect();
    const {
      rows: [row]
    } = await live.query(
      "select current_setting('data_directory') dir,current_setting('transaction_read_only') ro,pg_database_size(current_database()) bytes"
    );
    check(
      row.dir === source.data && row.ro === "on",
      "Live connection did not match the requested read-only Koed database."
    );
    return { port: String(port), bytes: Number(row.bytes) };
  } finally {
    await live.end();
  }
}
async function logicalCopy(source, info, dir) {
  const options = [
    "-U",
    "koed",
    "-d",
    "koed",
    "--no-owner",
    "--no-privileges",
    "--no-password"
  ];
  const dump = run(
    "pg_dump",
    [
      ...options,
      "--format=custom",
      "--compress=0",
      "--lock-wait-timeout=5s",
      "-h",
      "127.0.0.1",
      "-p",
      info.port
    ],
    {
      env: {
        ...env,
        PGPASSWORD: source.keys.POSTGRES_PASSWORD,
        PGOPTIONS: "-c default_transaction_read_only=on",
        PGSSLMODE: "disable"
      },
      stdio: ["ignore", "pipe", "ignore"]
    }
  );
  const restore = run(
    "pg_restore",
    [...options, "--exit-on-error", "-h", dir, "-p", "15478"],
    { stdio: ["pipe", "ignore", "ignore"] }
  );
  try {
    await Promise.all([
      dump.done,
      restore.done,
      pipeline(dump.child.stdout, restore.child.stdin)
    ]);
  } finally {
    for (const x of [dump, restore])
      if (x.child.exitCode === null) x.child.kill();
    await Promise.allSettled([dump.done, restore.done]);
  }
}
export async function snapshot(source, signal, work) {
  const linux = process.platform === "linux";
  // Keep the Unix socket short. On Linux /tmp may be a small tmpfs.
  const dir = fs.mkdtempSync(
    linux ? "/tmp/koed-study-" : "/private/tmp/koed-study-"
  );
  const cfg = join(dir, "postgresql.conf");
  let storage = dir;
  let data = join(storage, "db");
  let server,
    pool,
    interval,
    low = false;
  const guard = (required = 0) => {
    signal.throwIfAborted();
    protectSpace(storage, required);
    check(!low, "Study stopped at the disk reserve.");
  };
  try {
    if (linux) {
      const home = fs.realpathSync(homedir());
      checkStorage(home);
      check(
        home !== source.data && !home.startsWith(source.data + "/"),
        "Choose a Linux home directory outside PostgreSQL data."
      );
      storage = fs.mkdtempSync(join(home, ".koed-study-db-"));
      data = join(storage, "db");
    }
    guard();
    const running = fs.existsSync(join(source.data, "postmaster.pid"));
    const live = running ? await runningInfo(source) : null;
    if (live) {
      guard(Math.ceil(live.bytes * 1.4) + gib);
      console.log("Taking a consistent read-only backup of running Koed.");
      await run("initdb", [
        "-D",
        data,
        "-U",
        "koed",
        "--no-sync",
        "--encoding=UTF8",
        "--locale=C",
        "--auth=trust"
      ]).done;
    } else {
      console.log("Copying the stopped PostgreSQL database locally.");
      await copyStopped(source.data, data, guard);
    }
    guard();
    fs.writeFileSync(join(dir, "hba"), "local all koed trust\n");
    fs.writeFileSync(join(dir, "ident"), "");
    fs.writeFileSync(
      cfg,
      [
        "listen_addresses = ''",
        "unix_socket_directories = '" + dir + "'",
        "unix_socket_permissions = 0700",
        "hba_file = '" + dir + "/hba'",
        "ident_file = '" + dir + "/ident'",
        "port = 15478",
        "autovacuum = off",
        "max_wal_size = '256MB'",
        "temp_file_limit = '256MB'",
        "max_parallel_workers_per_gather = 0",
        "log_min_error_statement = panic",
        "log_parameter_max_length_on_error = 0",
        "log_statement = none",
        "jit = off"
      ].join("\n") + "\n"
    );
    server = spawn(
      binary("postgres"),
      ["-D", data, "-c", "config_file=" + cfg],
      { env, cwd: dir, stdio: "ignore" }
    );
    let failed = false;
    server.on("error", () => {
      failed = true;
    });
    const stop = () => {
      if (server.exitCode === null && server.signalCode === null)
        server.kill("SIGINT");
    };
    signal.addEventListener("abort", stop, { once: true });
    interval = setInterval(() => {
      try {
        protectSpace(storage);
      } catch {
        low = true;
        stop();
      }
    }, 1000);
    pool = new pg.Pool({
      host: dir,
      port: 15478,
      user: "koed",
      database: live ? "postgres" : "koed",
      ssl: false,
      max: 1,
      connectionTimeoutMillis: 2000
    });
    pool.on("error", () => {
      failed = true;
    });
    let ready = false;
    for (let i = 0; i < 150; i++) {
      guard();
      check(
        !failed && server.exitCode === null,
        "The isolated PostgreSQL server failed to start. Check version and locale compatibility."
      );
      try {
        await pool.query("select 1");
        ready = true;
        break;
      } catch {
        await delay(100);
      }
    }
    check(ready, "The study database did not start.");
    if (live) {
      await pool.query("create database koed");
      await pool.end();
      pool = undefined;
      await logicalCopy(source, live, dir);
      pool = new pg.Pool({
        host: dir,
        port: 15478,
        user: "koed",
        database: "koed",
        ssl: false,
        max: 1,
        connectionTimeoutMillis: 3000
      });
      pool.on("error", () => {
        failed = true;
      });
    }
    guard();
    const {
      rows: [row]
    } = await pool.query(
      "select current_setting('data_directory') dir,inet_server_addr() is null as local,current_database() db,current_setting('unix_socket_directories') socket"
    );
    validateTarget(data, dir, row);
    check(
      (
        await pool.query(
          "select to_regclass('drizzle.__drizzle_migrations') is not null as ok"
        )
      ).rows[0].ok,
      "Missing Koed schema history."
    );
    await runDbMigrations(pool, { migrationsFolder: join(lib, "drizzle") });
    return await work(pool, guard, dir, live ? "online" : "offline");
  } finally {
    clearInterval(interval);
    await pool?.end().catch(() => {});
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, "close");
      server.kill("SIGINT");
      await closed;
    }
    check(
      !fs.existsSync(join(data, "postmaster.pid")),
      "Study server did not shut down. Retained private temporary files for recovery."
    );
    if (storage !== dir) fs.rmSync(storage, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
