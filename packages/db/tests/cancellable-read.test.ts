import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cancellableRead } from "../src/cancellable-read.js";

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)("cancellable PostgreSQL reads", () => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  const observer = new pg.Pool({ connectionString });
  afterAll(async () => {
    await Promise.all([pool.end(), observer.end()]);
  });

  it("cancels an active statement with the work pool full and safely reuses its connection", async () => {
    const controller = new AbortController();
    const marker = "cancellable-read-test";
    const pending = cancellableRead(pool, controller.signal).query(
      "select $1::text, pg_sleep(15)",
      [marker]
    );
    const outcome = pending.catch((error: unknown) => error);
    try {
      const pid = await vi.waitFor(
        async () => {
          const { rows } = await observer.query<{ pid: number }>(
            `select pid from pg_stat_activity
           where application_name like 'koed-raw-fallback-%'
             and query = $1 and state = 'active'`,
            ["select $1::text, pg_sleep(15)"]
          );
          expect(rows).toHaveLength(1);
          return rows[0]!.pid;
        },
        { timeout: 4_000 }
      );
      controller.abort();
      expect(await outcome).toBe(controller.signal.reason);
      const { rows } = await pool.query<{ pid: number }>(
        "select pg_backend_pid() as pid"
      );
      expect(rows[0]?.pid).toBe(pid);
    } finally {
      controller.abort();
      await outcome;
    }
  }, 10_000);

  it("settles a cancelled checkout while its only work connection is occupied", async () => {
    const held = await pool.connect();
    const controller = new AbortController();
    try {
      const pending = cancellableRead(pool, controller.signal).query(
        "select 1"
      );
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(pool.waitingCount).toBe(1);
    } finally {
      held.release();
    }
    await expect(pool.query("select 1")).resolves.toMatchObject({
      rowCount: 1
    });
  });
});
