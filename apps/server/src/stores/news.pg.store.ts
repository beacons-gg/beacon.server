import type { DidKey, NewsPost } from "@beaconsgg/protocol-types";
import type { Pool } from "pg";
import type { NewsStore, StoredNewsPost } from "./news-store";

const COLUMNS = [
  "id",
  "title",
  "summary",
  "body",
  "kind",
  "pinned",
  "until",
  "games",
  "published_at",
  "updated_at",
  "updated_by",
] as const;

const UPSERT =
  `INSERT INTO news_posts (${COLUMNS.join(", ")}) VALUES (` +
  COLUMNS.map((_, i) => `$${String(i + 1)}`).join(", ") +
  ") ON CONFLICT (id) DO UPDATE SET " +
  COLUMNS.slice(1)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");

/** A DB row → the {@link StoredNewsPost} it holds. */
interface NewsDbRow {
  id: string;
  title: string;
  summary: string;
  body: string;
  kind: NewsPost["kind"];
  pinned: boolean;
  until: string | null;
  games: string | null;
  published_at: string;
  updated_at: string;
  updated_by: string;
}

function rowToPost(r: NewsDbRow): StoredNewsPost {
  return {
    id: r.id,
    title: r.title,
    summary: r.summary,
    body: r.body,
    kind: r.kind,
    pinned: r.pinned,
    ...(r.until !== null ? { until: r.until } : {}),
    ...(r.games !== null ? { games: JSON.parse(r.games) as string[] } : {}),
    publishedAt: r.published_at,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by as DidKey,
  };
}

/** Postgres {@link NewsStore}: the production twin, over `news_posts` (`0031_news`). */
export class PgNewsStore implements NewsStore {
  constructor(private readonly pool: Pool) {}

  async put(p: StoredNewsPost): Promise<void> {
    await this.pool.query(UPSERT, [
      p.id,
      p.title,
      p.summary,
      p.body,
      p.kind,
      p.pinned,
      p.until ?? null,
      p.games !== undefined ? JSON.stringify(p.games) : null,
      p.publishedAt,
      p.updatedAt,
      p.updatedBy,
    ]);
  }

  async remove(id: string): Promise<boolean> {
    const res = await this.pool.query("DELETE FROM news_posts WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async all(): Promise<StoredNewsPost[]> {
    const res = await this.pool.query<NewsDbRow>(
      `SELECT ${COLUMNS.join(", ")} FROM news_posts ORDER BY id`,
    );
    return res.rows.map(rowToPost);
  }
}
