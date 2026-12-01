import type { DidKey, NewsPost } from "@beaconsgg/protocol-types";

/** A post as the store keeps it: the post, and the admin who last wrote it. */
export type StoredNewsPost = NewsPost & { updatedBy: DidKey };

/**
 * Durable persistence for the server's news feed (`doc/spec/admin-api.md` §7), over the
 * `news_posts` table (`0031_news`). `NewsService` keeps an in-memory write-through cache over it,
 * so a feed read never touches the database.
 *
 * {@link PgNewsStore} implements it, and the service suites run on an in-memory fake
 * (`__tests__/memory-stores.ts`) held to the same parity suite.
 */
export interface NewsStore {
  /** Insert a post, or replace the one with its id. */
  put(post: StoredNewsPost): Promise<void>;
  /** Delete a post; true if a row was actually removed. */
  remove(id: string): Promise<boolean>;
  /** Every post, expired ones included, by id in byte order. The boot rehydrate. */
  all(): Promise<StoredNewsPost[]>;
}
