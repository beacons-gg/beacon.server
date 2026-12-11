import type {
  AppDataHeader,
  AppDataReaders,
  AppDataTier,
  DidKey,
  OpEnvelope,
} from "@beaconsgg/protocol-types";
import type { Pool, PoolClient } from "pg";
import type {
  AppDataGame,
  AppDataKey,
  AppDataPlace,
  AppDataRecord,
  AppDataSaveRow,
  AppDataStore,
  AppDataTotals,
  AppDataUsage,
  StoredDeleteAll,
  StoredReaders,
} from "./app-data-store";
import { inTransaction } from "./pg-transaction";

const COLUMNS = [
  "account",
  "game",
  "name",
  "header",
  "record_hash",
  "hash",
  "size",
  "tier",
  "archive",
  "object",
  "active_at",
  "used_at",
] as const;

const SELECT_ROWS = `SELECT ${COLUMNS.filter((c) => c !== "header").join(", ")} FROM app_data_saves`;

const UPSERT_SAVE =
  `INSERT INTO app_data_saves (${COLUMNS.join(", ")}) VALUES (` +
  COLUMNS.map((_, i) => `$${String(i + 1)}`).join(", ") +
  ") ON CONFLICT (account, game, name) DO UPDATE SET " +
  COLUMNS.slice(3)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");

/** The save a move or a removal read, still as it was: $1 to $5 are {@link asRead}'s. */
const AS_READ =
  "account = $1 AND game = $2 AND name = $3 AND record_hash = $4 AND object IS NOT DISTINCT FROM $5";

/** A DB row → the {@link AppDataRecord} it holds. */
interface SaveDbRow {
  account: string;
  game: string;
  name: string;
  header: string;
  record_hash: string;
  hash: string | null;
  size: number;
  tier: string;
  archive: boolean;
  object: string | null;
  active_at: string;
  used_at: string;
}

function rowToSave(r: Omit<SaveDbRow, "header">): AppDataSaveRow {
  return {
    account: r.account as DidKey,
    game: r.game,
    name: r.name,
    recordHash: r.record_hash,
    hash: r.hash,
    size: r.size,
    tier: r.tier as AppDataTier,
    archive: r.archive,
    object: r.object,
    activeAt: r.active_at,
    usedAt: r.used_at,
  };
}

const rowToRecord = (r: SaveDbRow): AppDataRecord => ({
  ...rowToSave(r),
  header: JSON.parse(r.header) as AppDataHeader,
});

const keyOf = ({ account, game, name }: AppDataKey): string[] => [account, game, name];
const asRead = (record: AppDataSaveRow): (string | null)[] => [
  ...keyOf(record),
  record.recordHash,
  record.object,
];

/** Postgres {@link AppDataStore}: the production twin, over the `app_data_*` tables (`0034_app_data`). */
export class PgAppDataStore implements AppDataStore {
  constructor(private readonly pool: Pool) {}

  async read(account: DidKey, game: string): Promise<AppDataGame> {
    // One round trip: a version check runs at every start of every game. The outer joins give one
    // row even when there is no save, and repeat the reader list and the deletion on each of the
    // few rows a game has.
    const res = await this.pool.query<
      { [K in keyof SaveDbRow]: SaveDbRow[K] | null } & {
        list: string | null;
        list_active_at: string | null;
        envelope: string | null;
        envelope_active_at: string | null;
      }
    >(
      `SELECT ${COLUMNS.map((c) => `s.${c}`).join(", ")}, ` +
        "r.list, r.active_at AS list_active_at, " +
        "d.envelope, d.active_at AS envelope_active_at " +
        "FROM (SELECT $1::text AS account, $2::text AS game) k " +
        "LEFT JOIN app_data_saves s ON s.account = k.account AND s.game = k.game " +
        "LEFT JOIN app_data_readers r ON r.account = k.account AND r.game = k.game " +
        "LEFT JOIN app_data_deletions d ON d.account = k.account " +
        "ORDER BY s.name",
      [account, game],
    );
    const first = res.rows[0];
    return {
      records: res.rows.filter((r) => r.account !== null).map((r) => rowToRecord(r as SaveDbRow)),
      ...(first?.list != null
        ? {
            readers: {
              list: JSON.parse(first.list) as AppDataReaders,
              activeAt: first.list_active_at as string,
            },
          }
        : {}),
      ...(first?.envelope != null
        ? {
            deletedAll: {
              env: JSON.parse(first.envelope) as OpEnvelope,
              activeAt: first.envelope_active_at as string,
            },
          }
        : {}),
    };
  }

  async usage(account: DidKey): Promise<AppDataUsage> {
    const res = await this.pool.query<{
      records: string;
      saves: string;
      bytes: string;
      lists: string;
      deleted_all: boolean;
    }>(
      "SELECT COUNT(*) AS records, COUNT(hash) AS saves, COALESCE(SUM(size), 0) AS bytes, " +
        "(SELECT COUNT(*) FROM app_data_readers WHERE account = $1) AS lists, " +
        "EXISTS (SELECT 1 FROM app_data_deletions WHERE account = $1) AS deleted_all " +
        "FROM app_data_saves WHERE account = $1",
      [account],
    );
    const row = res.rows[0];
    const readerLists = Number(row?.lists ?? 0);
    return {
      saves: Number(row?.saves ?? 0),
      bytes: Number(row?.bytes ?? 0),
      readerLists,
      known: Number(row?.records ?? 0) > 0 || readerLists > 0 || (row?.deleted_all ?? false),
    };
  }

  async body(key: AppDataKey): Promise<Buffer | undefined> {
    const res = await this.pool.query<{ body: Buffer }>(
      "SELECT body FROM app_data_bodies WHERE account = $1 AND game = $2 AND name = $3",
      keyOf(key),
    );
    return res.rows[0]?.body;
  }

  put(record: AppDataRecord, body: Buffer | null, keepDeletions: number): Promise<void> {
    return inTransaction(this.pool, async (client) => {
      const held = await client.query<{ object: string | null }>(
        "SELECT object FROM app_data_saves WHERE account = $1 AND game = $2 AND name = $3 FOR UPDATE",
        keyOf(record),
      );
      await client.query(UPSERT_SAVE, [
        ...keyOf(record),
        JSON.stringify(record.header),
        record.recordHash,
        record.hash,
        record.size,
        record.tier,
        record.archive,
        record.object,
        record.activeAt,
        record.usedAt,
      ]);
      await this.replaceBody(client, record, body);
      await this.swapObject(client, held.rows[0]?.object ?? null, record.object, record.usedAt);
      if (record.hash === null) {
        await client.query(
          "DELETE FROM app_data_saves s USING (" +
            "SELECT game, name FROM app_data_saves WHERE account = $1 AND hash IS NULL " +
            "ORDER BY used_at DESC, game, name OFFSET $2" +
            ") old WHERE s.account = $1 AND s.game = old.game AND s.name = old.name",
          [record.account, keepDeletions],
        );
      }
    });
  }

  move(from: AppDataSaveRow, to: AppDataPlace, body: Buffer | null, now: string): Promise<boolean> {
    return inTransaction(this.pool, async (client) => {
      const res = await client.query(
        `UPDATE app_data_saves SET tier = $6, object = $7 WHERE ${AS_READ}`,
        [...asRead(from), to.tier, to.object],
      );
      if ((res.rowCount ?? 0) === 0) return false;
      await this.replaceBody(client, from, body);
      await this.swapObject(client, from.object, to.object, now);
      return true;
    });
  }

  remove(record: AppDataRecord, now: string): Promise<boolean> {
    return inTransaction(this.pool, async (client) => {
      const res = await client.query(`DELETE FROM app_data_saves WHERE ${AS_READ}`, asRead(record));
      if ((res.rowCount ?? 0) === 0) return false;
      await this.replaceBody(client, record, null);
      await this.swapObject(client, record.object, null, now);
      return true;
    });
  }

  deleteAll(
    account: DidKey,
    stored: StoredDeleteAll,
  ): Promise<{ saves: number; objects: string[] }> {
    return inTransaction(this.pool, async (client) => {
      const res = await client.query<{ saves: string; objects: string[] | null }>(
        "WITH gone AS (DELETE FROM app_data_saves WHERE account = $1 RETURNING hash, object), " +
          "listed AS (INSERT INTO app_data_garbage (object, listed_at) " +
          "SELECT object, $2 FROM gone WHERE object IS NOT NULL ON CONFLICT DO NOTHING), " +
          "bodies AS (DELETE FROM app_data_bodies WHERE account = $1) " +
          "SELECT COUNT(hash) AS saves, " +
          "array_agg(object ORDER BY object) FILTER (WHERE object IS NOT NULL) AS objects FROM gone",
        [account, stored.activeAt],
      );
      await client.query(
        "INSERT INTO app_data_deletions (account, envelope, active_at) VALUES ($1, $2, $3) " +
          "ON CONFLICT (account) DO UPDATE SET envelope = excluded.envelope, " +
          "active_at = excluded.active_at",
        [account, JSON.stringify(stored.env), stored.activeAt],
      );
      return { saves: Number(res.rows[0]?.saves ?? 0), objects: res.rows[0]?.objects ?? [] };
    });
  }

  async putReaders(account: DidKey, game: string, readers: StoredReaders): Promise<void> {
    await this.pool.query(
      "INSERT INTO app_data_readers (account, game, list, active_at) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (account, game) DO UPDATE SET list = excluded.list, " +
        "active_at = excluded.active_at",
      [account, game, JSON.stringify(readers.list), readers.activeAt],
    );
  }

  async touch(
    account: DidKey,
    game: string,
    now: string,
    opts: { names?: readonly string[]; used?: boolean },
  ): Promise<void> {
    await this.pool.query(
      "WITH lists AS (UPDATE app_data_readers SET active_at = $3 WHERE account = $1 AND game = $2), " +
        "deletions AS (UPDATE app_data_deletions SET active_at = $3 WHERE account = $1) " +
        `UPDATE app_data_saves SET active_at = $3${opts.used ? ", used_at = $3" : ""} ` +
        "WHERE account = $1 AND game = $2 AND ($4::text[] IS NULL OR name = ANY ($4))",
      [account, game, now, opts.names ?? null],
    );
  }

  async totals(): Promise<AppDataTotals> {
    const res = await this.pool.query<{ tier: string; saves: string; bytes: string }>(
      "SELECT tier, COUNT(*) AS saves, SUM(size) AS bytes FROM app_data_saves " +
        "WHERE hash IS NOT NULL GROUP BY tier",
    );
    const bytes = (tier: AppDataTier): number =>
      Number(res.rows.find((r) => r.tier === tier)?.bytes ?? 0);
    return {
      saves: res.rows.reduce((sum, r) => sum + Number(r.saves), 0),
      hotBytes: bytes("hot"),
      coldBytes: bytes("cold"),
    };
  }

  async tierBytes(tier: AppDataTier): Promise<number> {
    const res = await this.pool.query<{ bytes: string }>(
      "SELECT COALESCE(SUM(size), 0) AS bytes FROM app_data_saves " +
        "WHERE tier = $1 AND hash IS NOT NULL",
      [tier],
    );
    return Number(res.rows[0]?.bytes ?? 0);
  }

  async idle(limit: number, before?: string): Promise<AppDataSaveRow[]> {
    const res = await this.pool.query<Omit<SaveDbRow, "header">>(
      `${SELECT_ROWS} WHERE tier = 'hot' AND hash IS NOT NULL ` +
        "AND ($2::text IS NULL OR used_at < $2) ORDER BY used_at, account, game, name LIMIT $1",
      [limit, before ?? null],
    );
    return res.rows.map(rowToSave);
  }

  async unplaced(limit: number): Promise<AppDataSaveRow[]> {
    const res = await this.pool.query<Omit<SaveDbRow, "header">>(
      `${SELECT_ROWS} WHERE tier = 'cold' AND hash IS NOT NULL AND object IS NULL ` +
        "ORDER BY used_at, account, game, name LIMIT $1",
      [limit],
    );
    return res.rows.map(rowToSave);
  }

  async expire(before: string, limit: number, now: string): Promise<number> {
    const res = await this.pool.query<{ gone: string }>(
      "WITH gone AS (DELETE FROM app_data_saves s USING (" +
        "SELECT account, game, name FROM app_data_saves WHERE active_at < $1 " +
        "ORDER BY active_at LIMIT $2" +
        ") due WHERE s.account = due.account AND s.game = due.game AND s.name = due.name " +
        "AND s.active_at < $1 RETURNING s.account, s.game, s.name, s.object), " +
        "listed AS (INSERT INTO app_data_garbage (object, listed_at) " +
        "SELECT object, $3 FROM gone WHERE object IS NOT NULL ON CONFLICT DO NOTHING), " +
        "bodies AS (DELETE FROM app_data_bodies b USING gone " +
        "WHERE b.account = gone.account AND b.game = gone.game AND b.name = gone.name), " +
        "lists AS (DELETE FROM app_data_readers WHERE active_at < $1), " +
        "deletions AS (DELETE FROM app_data_deletions WHERE active_at < $1) " +
        "SELECT COUNT(*) AS gone FROM gone",
      [before, limit, now],
    );
    return Number(res.rows[0]?.gone ?? 0);
  }

  async reserve(object: string, now: string): Promise<void> {
    await this.pool.query(
      "INSERT INTO app_data_garbage (object, listed_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [object, now],
    );
  }

  async objectsAfter(object: string, limit: number): Promise<string[]> {
    const res = await this.pool.query<{ object: string }>(
      "SELECT object FROM app_data_saves WHERE object IS NOT NULL AND object <> $1 " +
        "ORDER BY object < $1, object LIMIT $2",
      [object, limit],
    );
    return res.rows.map((r) => r.object);
  }

  async garbage(limit: number, before?: string): Promise<string[]> {
    const res = await this.pool.query<{ object: string }>(
      "SELECT object FROM app_data_garbage g WHERE ($2::text IS NULL OR listed_at < $2) " +
        "AND NOT EXISTS (SELECT 1 FROM app_data_saves s WHERE s.object = g.object) " +
        "ORDER BY listed_at, object LIMIT $1",
      [limit, before ?? null],
    );
    return res.rows.map((r) => r.object);
  }

  async forget(object: string): Promise<void> {
    await this.pool.query("DELETE FROM app_data_garbage WHERE object = $1", [object]);
  }

  /** Make `body` the one the database holds under the key, or hold none. */
  private async replaceBody(
    client: PoolClient,
    key: AppDataKey,
    body: Buffer | null,
  ): Promise<void> {
    if (body === null) {
      await client.query(
        "DELETE FROM app_data_bodies WHERE account = $1 AND game = $2 AND name = $3",
        keyOf(key),
      );
    } else {
      await client.query(
        "INSERT INTO app_data_bodies (account, game, name, body) VALUES ($1, $2, $3, $4) " +
          "ON CONFLICT (account, game, name) DO UPDATE SET body = excluded.body",
        [...keyOf(key), body],
      );
    }
  }

  /** The save uses `next` from here and no longer `previous`. */
  private async swapObject(
    client: PoolClient,
    previous: string | null,
    next: string | null,
    now: string,
  ): Promise<void> {
    if (previous === next) return;
    if (next !== null) {
      await client.query("DELETE FROM app_data_garbage WHERE object = $1", [next]);
    }
    if (previous !== null) {
      await client.query(
        "INSERT INTO app_data_garbage (object, listed_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [previous, now],
      );
    }
  }
}
