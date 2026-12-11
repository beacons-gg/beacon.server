import type { Pool, PoolClient } from "pg";

/** Run `fn` inside one BEGIN…COMMIT on a client of its own, and roll back on any throw. */
export async function inTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (err) {
    // Roll back best-effort, then release the client AS FAILED (`release(err)`) so a connection
    // broken mid-transaction is destroyed + evicted from the pool — not handed to the next caller in
    // an aborted-transaction state. A plain `release()` in a `finally` would return it clean.
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection likely already broken; the failed release below discards it */
    }
    client.release(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}
