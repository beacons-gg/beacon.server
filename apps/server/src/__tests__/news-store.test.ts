import type { DidKey } from "@beaconsgg/protocol-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { NewsStore, StoredNewsPost } from "../stores/news-store";
import { PgNewsStore } from "../stores/news.pg.store";
import { MemoryNewsStore } from "./memory-stores";
import { memoryTwin, pgTwin, type StoreTwin } from "./pg-twin";

/**
 * The news store (`0031_news`, `doc/spec/admin-api.md` §7), run against Postgres and the memory
 * store the service suites use: the upsert, the optional fields coming back absent rather than
 * null, the games list round trip, the delete's report and byte order.
 */

const ADMIN = "did:key:zAdmin" as DidKey;
const T1 = "2026-12-01T00:00:00.000Z";

function post(id: string, over: Partial<StoredNewsPost> = {}): StoredNewsPost {
  return {
    id,
    title: "Event weekend",
    summary: "Double points on Saturday.",
    body: "Bring a friend.",
    kind: "event",
    pinned: false,
    publishedAt: T1,
    updatedAt: T1,
    updatedBy: ADMIN,
    ...over,
  };
}

const twins: StoreTwin<NewsStore>[] = [
  memoryTwin(() => new MemoryNewsStore()),
  pgTwin((pool) => new PgNewsStore(pool), ["news_posts"]),
];

describe.each(twins)("NewsStore parity ($name)", (twin) => {
  beforeEach(() => twin.reset());

  it("keeps every field, the games list and the pinned flag included", async () => {
    const store = await twin.open();
    const full = post("01JZ0000000000000000000001", {
      pinned: true,
      until: "2027-01-01T00:00:00.000Z",
      games: ["kites", "other-game"],
    });
    await store.put(full);
    expect(await store.all()).toEqual([full]);
  });

  it("a post without its optional fields comes back without them, not with nulls", async () => {
    const store = await twin.open();
    await store.put(post("01JZ0000000000000000000001"));
    const [row] = await store.all();
    expect(row).not.toHaveProperty("until");
    expect(row).not.toHaveProperty("games");
  });

  it("a second put of an id replaces the post", async () => {
    const store = await twin.open();
    await store.put(post("01JZ0000000000000000000001", { games: ["kites"] }));
    const edited = post("01JZ0000000000000000000001", {
      title: "Event weekend, moved",
      updatedAt: "2026-12-02T00:00:00.000Z",
    });
    await store.put(edited);
    expect(await store.all()).toEqual([edited]);
  });

  it("remove says whether a row was there", async () => {
    const store = await twin.open();
    await store.put(post("01JZ0000000000000000000001"));
    expect(await store.remove("01JZ0000000000000000000001")).toBe(true);
    expect(await store.remove("01JZ0000000000000000000001")).toBe(false);
    expect(await store.all()).toEqual([]);
  });

  it("lists by id in byte order", async () => {
    const store = await twin.open();
    // `0b` and `0C` split byte order (`0C` first) from a linguistic collation (`0b` first).
    for (const id of ["01JZ00000000000000000000b", "01JZ00000000000000000000C", "01JZ0"]) {
      await store.put(post(id));
    }
    expect((await store.all()).map((p) => p.id)).toEqual([
      "01JZ0",
      "01JZ00000000000000000000C",
      "01JZ00000000000000000000b",
    ]);
  });
});
