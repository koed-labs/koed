import { randomUUID } from "node:crypto";
import pg from "pg";

export interface DatabaseRead {
  query<Row extends pg.QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<pg.QueryResult<Row>>;
}

function checkout(pool: pg.Pool, signal: AbortSignal): Promise<pg.PoolClient> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("PostgreSQL read aborted", { cause: signal.reason })
      );
    signal.addEventListener("abort", abort, { once: true });
    void pool.connect().then(
      (client) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) client.release();
        else resolve(client);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(
          error instanceof Error
            ? error
            : new Error("Could not acquire a PostgreSQL connection", {
                cause: error
              })
        );
      }
    );
  });
}

// Cancellation must still work when all ordinary connections are busy.
// Bound extra connections across concurrent searches on the same pool.
const controlReads = new WeakMap<pg.Pool, number>();
const maxControlReads = 2;

async function cancelPostgresRead(
  pool: pg.Pool,
  pid: number,
  applicationName: string
): Promise<boolean> {
  const active = controlReads.get(pool) ?? 0;
  // When saturated, the caller discards the target instead of reusing it.
  if (active >= maxControlReads) return false;
  controlReads.set(pool, active + 1);
  try {
    return await sendCancellation(pool, pid, applicationName);
  } finally {
    controlReads.set(pool, controlReads.get(pool)! - 1);
  }
}

async function sendCancellation(
  pool: pg.Pool,
  pid: number,
  applicationName: string
): Promise<boolean> {
  // A saturated work pool must not make cancellation wait behind its target.
  const control = new pg.Client({
    ...pool.options,
    password: pool.options.password,
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
    statement_timeout: 2_000
  });
  control.on("error", () => undefined);
  try {
    await control.connect();
    const { rows } = await control.query<{ cancelled: boolean }>(
      `select pg_cancel_backend(pid) as cancelled
       from pg_stat_activity
       where pid = $1 and application_name = $2
         and datname = current_database() and usename = current_user
         and state = 'active'`,
      [pid, applicationName]
    );
    return rows[0]?.cancelled === true;
  } finally {
    await control.end().catch(() => undefined);
  }
}

export function cancellableRead(
  pool: pg.Pool,
  signal: AbortSignal
): DatabaseRead {
  return {
    async query<Row extends pg.QueryResultRow>(
      text: string,
      values?: unknown[]
    ) {
      const client = await checkout(pool, signal);
      let released = false;
      let cancellation: Promise<void> | undefined;
      const destroy = () => {
        released = true;
        client.release(true);
      };
      try {
        signal.throwIfAborted();
        // Pin transaction-pooling proxies to one backend and give this read
        // a unique target that expires when the transaction ends.
        await client.query("begin read only");
        const applicationName = `koed-raw-fallback-${randomUUID()}`;
        const { rows } = await client.query<{ pid: number }>(
          "select pg_backend_pid() as pid, set_config('application_name', $1, true)",
          [applicationName]
        );
        signal.throwIfAborted();
        const pending = client.query<Row>(text, values);
        const abort = () => {
          cancellation = cancelPostgresRead(pool, rows[0]!.pid, applicationName)
            .catch(() => false)
            .then((cancelled) => {
              if (!cancelled) destroy();
            });
        };
        signal.addEventListener("abort", abort, { once: true });
        try {
          const result = await pending;
          signal.throwIfAborted();
          return result;
        } catch (error) {
          if (
            signal.aborted &&
            (released ||
              (error instanceof pg.DatabaseError && error.code === "57014"))
          )
            throw signal.reason;
          throw error;
        } finally {
          signal.removeEventListener("abort", abort);
        }
      } finally {
        // A late cancel must never reach the next borrower of this connection.
        await cancellation;
        if (!released) {
          await client.query("rollback").then(
            () => client.release(),
            () => destroy()
          );
        }
      }
    }
  };
}
