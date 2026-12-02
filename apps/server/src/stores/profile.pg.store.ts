import type { DidKey, ProfileDoc } from "@beaconsgg/protocol-types";
import type { Pool } from "pg";
import type { ProfileRecord, ProfileStore } from "./profile-store";

/** What a removed row's `doc` holds: the account, the version and the kept revocations, unsigned. */
interface RemovedDoc {
  id: DidKey;
  version: number;
  revoked: DidKey[];
}

/** One `profiles` row. */
interface ProfileRow {
  doc: ProfileDoc | RemovedDoc;
  kept_revoked: DidKey[];
}

/**
 * Postgres {@link ProfileStore} — the production twin. Its own table (`profiles`, JSONB doc, from
 * `0001_init`, and the removal columns from `0033_profile_removal`). `ProfilesService` stays a
 * write-through cache over it so a revoked device stays revoked across a restart.
 *
 * A row is removed when its `doc` carries no `proof`, a shape no accepted profile has. The doc says
 * so itself, so the rows stay right across a rollback to a build without `kept_revoked`: that build
 * reads a removed row's `revoked` and keeps refusing those devices, and a profile it writes over the
 * row reads as held again here.
 */
export class PgProfileStore implements ProfileStore {
  constructor(private readonly pool: Pool) {}

  async put(record: ProfileRecord): Promise<void> {
    const doc: ProfileDoc | RemovedDoc = record.profile ?? {
      id: record.id,
      version: record.version,
      revoked: record.keptRevoked,
    };
    await this.pool.query(
      "INSERT INTO profiles (id, doc, kept_revoked) VALUES ($1, $2, $3) " +
        "ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, kept_revoked = excluded.kept_revoked",
      [record.id, JSON.stringify(doc), JSON.stringify(record.keptRevoked)],
    );
  }

  async all(): Promise<ProfileRecord[]> {
    const res = await this.pool.query<ProfileRow>("SELECT doc, kept_revoked FROM profiles");
    return res.rows.map(({ doc, kept_revoked }) => ({
      id: doc.id,
      version: doc.version,
      ...("proof" in doc ? { profile: doc } : {}),
      keptRevoked: kept_revoked,
    }));
  }

  async count(): Promise<number> {
    const res = await this.pool.query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM profiles WHERE doc ? 'proof'",
    );
    return Number(res.rows[0]?.n ?? 0);
  }
}
