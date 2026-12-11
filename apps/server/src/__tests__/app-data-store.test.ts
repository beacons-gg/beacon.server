import type { AppDataHeader, AppDataReaders, DidKey, OpEnvelope } from "@beaconsgg/protocol-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppDataRecord, AppDataSaveRow, AppDataStore } from "../stores/app-data-store";
import { PgAppDataStore } from "../stores/app-data.pg.store";
import { MemoryAppDataStore } from "./memory-stores";
import { memoryTwin, pgTwin, type StoreTwin } from "./pg-twin";

// Run against every twin, so the fake the service suites stand on can't drift from Postgres. The
// list of unused objects is what matters most here: an object missing from it is never deleted, and
// an object on it that a save still uses is data a player loses.

const ALICE = "did:key:zAlice" as DidKey;
const BOB = "did:key:zBob" as DidKey;
const at = (day: number): string => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;

/** A record as the service hands one over. The store reads nothing in the header. */
function save(name: string, over: Partial<AppDataRecord> = {}): AppDataRecord {
  const hash = over.hash === undefined ? `body-${name}` : over.hash;
  return {
    account: ALICE,
    game: "cards",
    name,
    header: { name, future: { kept: "ünïcode \u0000" } } as unknown as AppDataHeader,
    recordHash: `record-${name}`,
    hash,
    size: hash === null ? 0 : 10,
    tier: "hot",
    archive: false,
    object: null,
    activeAt: at(1),
    usedAt: at(1),
    ...over,
  };
}
const deletion = (name: string, over: Partial<AppDataRecord> = {}): AppDataRecord =>
  save(name, { hash: null, ...over });
const cold = (name: string, object: string | null, over: Partial<AppDataRecord> = {}) =>
  save(name, { tier: "cold", object, ...over });

const BODY = Buffer.from([0, 1, 2, 253, 254, 255]);
const KEEP = 64;
const list = (version: number): AppDataReaders => ({ version }) as unknown as AppDataReaders;
const env = (nonce: string): OpEnvelope => ({ nonce }) as unknown as OpEnvelope;

const twins: StoreTwin<AppDataStore>[] = [
  memoryTwin(() => new MemoryAppDataStore()),
  pgTwin(
    (pool) => new PgAppDataStore(pool),
    [
      "app_data_saves",
      "app_data_bodies",
      "app_data_readers",
      "app_data_deletions",
      "app_data_garbage",
    ],
  ),
];

describe.each(twins)("AppDataStore: $name twin", (twin) => {
  let store: AppDataStore;
  const names = async (account = ALICE, game = "cards") =>
    (await store.read(account, game)).records.map((r) => r.name);

  beforeEach(async () => {
    await twin.reset();
    store = await twin.open();
  });

  it("reads back one game's records as they were stored, by name", async () => {
    expect(await store.read(ALICE, "cards")).toEqual({ records: [] });
    const [main, old] = [save("main"), deletion("old")];
    await store.put(old, null, KEEP);
    await store.put(main, BODY, KEEP);
    await store.put(save("main", { game: "other" }), BODY, KEEP);
    await store.put(save("main", { account: BOB }), BODY, KEEP);
    expect(await store.read(ALICE, "cards")).toEqual({ records: [main, old] });
    expect(await store.body(main)).toEqual(BODY);
    expect(await store.body(old)).toBeUndefined();
  });

  it("reads the reader list and the last deletion of everything without a save", async () => {
    await store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) });
    await store.putReaders(ALICE, "cards", { list: list(2), activeAt: at(2) });
    await store.deleteAll(ALICE, { env: env("n"), activeAt: at(3) });
    const held = await store.read(ALICE, "cards");
    expect(held).toEqual({
      records: [],
      readers: { list: list(2), activeAt: at(2) },
      deletedAll: { env: env("n"), activeAt: at(3) },
    });
    // The list is one game's, and the deletion is the account's.
    expect((await store.read(ALICE, "other")).readers).toBeUndefined();
    expect((await store.read(ALICE, "other")).deletedAll).toBeDefined();
  });

  it("counts what an account holds, deletion records left out", async () => {
    expect(await store.usage(ALICE)).toEqual({
      saves: 0,
      bytes: 0,
      readerLists: 0,
      known: false,
    });
    await store.put(save("main"), BODY, KEEP);
    await store.put(cold("big", "o1", { game: "other", size: 500 }), null, KEEP);
    await store.put(deletion("gone"), null, KEEP);
    await store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) });
    expect(await store.usage(ALICE)).toEqual({
      saves: 2,
      bytes: 510,
      readerLists: 1,
      known: true,
    });
    expect(await store.totals()).toEqual({ saves: 2, hotBytes: 10, coldBytes: 500 });
    expect([await store.tierBytes("hot"), await store.tierBytes("cold")]).toEqual([10, 500]);
  });

  it.each([
    ["a deletion record", () => store.put(deletion("gone"), null, KEEP)],
    ["a reader list", () => store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) })],
    ["a deletion of everything", () => store.deleteAll(ALICE, { env: env("n"), activeAt: at(1) })],
  ])("knows an account by %s alone", async (_what, write) => {
    await write();
    expect((await store.usage(ALICE)).known).toBe(true);
    expect((await store.usage(BOB)).known).toBe(false);
  });

  it("lists the object a write replaces and takes the new one off the list", async () => {
    await store.reserve("o1", at(1));
    expect(await store.garbage(10)).toEqual(["o1"]);
    await store.put(cold("main", "o1"), null, KEEP);
    expect(await store.garbage(10)).toEqual([]);

    await store.reserve("o2", at(2));
    await store.put(cold("main", "o2"), null, KEEP);
    expect(await store.garbage(10)).toEqual(["o1"]);

    // Back to the database, and then deleted.
    await store.put(save("main"), BODY, KEEP);
    expect(await store.garbage(10)).toEqual(["o1", "o2"]);
    await store.put(deletion("main"), null, KEEP);
    expect(await store.body(save("main"))).toBeUndefined();
    for (const object of ["o1", "o2"]) await store.forget(object);
    expect(await store.garbage(10)).toEqual([]);
  });

  it("keeps the newest deletion records of an account and every save", async () => {
    await store.put(save("main"), BODY, 2);
    await store.put(deletion("a", { usedAt: at(1) }), null, 2);
    await store.put(deletion("b", { usedAt: at(2), game: "other" }), null, 2);
    await store.put(deletion("c", { account: BOB, usedAt: at(1) }), null, 2);
    await store.put(deletion("d", { usedAt: at(3) }), null, 2);
    expect(await names()).toEqual(["d", "main"]);
    expect(await names(ALICE, "other")).toEqual(["b"]);
    expect(await names(BOB)).toEqual(["c"]);
  });

  it("moves a save to the bucket and back, the body with it", async () => {
    const main = save("main");
    await store.put(main, BODY, KEEP);
    await store.reserve("o1", at(2));
    expect(await store.move(main, { tier: "cold", object: "o1" }, null, at(2))).toBe(true);
    const moved = (await store.read(ALICE, "cards")).records[0]!;
    expect(moved).toEqual(cold("main", "o1"));
    expect(await store.body(main)).toBeUndefined();
    expect(await store.garbage(10)).toEqual([]);

    expect(await store.move(moved, { tier: "hot", object: null }, BODY, at(3))).toBe(true);
    expect((await store.read(ALICE, "cards")).records).toEqual([main]);
    expect(await store.body(main)).toEqual(BODY);
    expect(await store.garbage(10)).toEqual(["o1"]);
  });

  it("neither moves nor removes a save that changed since it was read", async () => {
    const read = save("main");
    const written = save("main", { recordHash: "newer" });
    await store.put(written, BODY, KEEP);
    await store.reserve("o1", at(2));
    expect(await store.move(read, { tier: "cold", object: "o1" }, null, at(2))).toBe(false);
    expect(await store.remove(read, at(2))).toBe(false);
    expect((await store.read(ALICE, "cards")).records).toEqual([written]);
    expect(await store.body(written)).toEqual(BODY);
    // The object was written for nothing, so it stays on the list.
    expect(await store.garbage(10)).toEqual(["o1"]);

    const moved = cold("main", "o2", { recordHash: "newer" });
    await store.put(moved, null, KEEP);
    expect(await store.remove(written, at(3))).toBe(false);
    expect(await store.remove(moved, at(3))).toBe(true);
    expect(await names()).toEqual([]);
    expect(await store.garbage(10)).toEqual(["o1", "o2"]);
  });

  it("deletes everything of one account and says how many saves there were", async () => {
    await store.put(save("main"), BODY, KEEP);
    await store.put(cold("big", "o1", { game: "other" }), null, KEEP);
    await store.put(deletion("gone"), null, KEEP);
    await store.put(save("main", { account: BOB }), BODY, KEEP);
    await store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) });
    const all = (nonce: string) => ({ env: env(nonce), activeAt: at(5) });
    expect(await store.deleteAll(ALICE, all("n1"))).toEqual({ saves: 2, objects: ["o1"] });
    expect(await names()).toEqual([]);
    expect(await names(ALICE, "other")).toEqual([]);
    expect(await store.body(save("main"))).toBeUndefined();
    expect(await store.garbage(10)).toEqual(["o1"]);
    expect(await names(BOB)).toEqual(["main"]);
    expect((await store.read(ALICE, "cards")).readers).toBeDefined();

    expect(await store.deleteAll(ALICE, all("n2"))).toEqual({ saves: 0, objects: [] });
    expect((await store.read(ALICE, "cards")).deletedAll).toEqual(all("n2"));
  });

  it("moves the dates of the saves that were asked for", async () => {
    await store.put(save("main"), BODY, KEEP);
    await store.put(save("replays"), BODY, KEEP);
    await store.put(save("main", { game: "other" }), BODY, KEEP);
    await store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) });
    await store.deleteAll(BOB, { env: env("n"), activeAt: at(1) });
    const dates = async (game = "cards") =>
      (await store.read(ALICE, game)).records.map((r) => [r.name, r.activeAt, r.usedAt]);

    await store.touch(ALICE, "cards", at(5), {});
    expect(await dates()).toEqual([
      ["main", at(5), at(1)],
      ["replays", at(5), at(1)],
    ]);
    expect((await store.read(ALICE, "cards")).readers?.activeAt).toBe(at(5));
    await store.touch(ALICE, "cards", at(6), { names: ["main"], used: true });
    expect(await dates()).toEqual([
      ["main", at(6), at(6)],
      ["replays", at(5), at(1)],
    ]);
    expect(await dates("other")).toEqual([["main", at(1), at(1)]]);
    await store.touch(BOB, "cards", at(7), {});
    expect((await store.read(BOB, "cards")).deletedAll?.activeAt).toBe(at(7));
  });

  it("finds the hot saves unused for longest and the cold ones with no object", async () => {
    await store.put(save("b", { usedAt: at(2) }), BODY, KEEP);
    await store.put(save("a", { usedAt: at(3) }), BODY, KEEP);
    await store.put(save("c", { usedAt: at(4) }), BODY, KEEP);
    await store.put(cold("in-bucket", "o1"), null, KEEP);
    await store.put(cold("in-database", null), BODY, KEEP);
    await store.put(deletion("gone"), null, KEEP);
    const found = (records: AppDataSaveRow[]) => records.map((r) => r.name);
    expect(found(await store.idle(2))).toEqual(["b", "a"]);
    expect(found(await store.idle(10, at(4)))).toEqual(["b", "a"]);
    expect(found(await store.unplaced(10))).toEqual(["in-database"]);
  });

  it("expires what nobody touched, a batch at a time", async () => {
    await store.put(save("main", { activeAt: at(1) }), BODY, KEEP);
    await store.put(cold("big", "o1", { activeAt: at(2) }), null, KEEP);
    await store.put(deletion("gone", { activeAt: at(3) }), null, KEEP);
    await store.put(save("kept", { activeAt: at(9) }), BODY, KEEP);
    await store.putReaders(ALICE, "cards", { list: list(1), activeAt: at(1) });
    await store.putReaders(ALICE, "other", { list: list(1), activeAt: at(9) });
    await store.deleteAll(BOB, { env: env("n"), activeAt: at(1) });

    expect(await store.expire(at(5), 2, at(9))).toBe(2);
    expect(await names()).toEqual(["gone", "kept"]);
    expect(await store.body(save("main"))).toBeUndefined();
    expect(await store.garbage(10)).toEqual(["o1"]);
    expect(await store.expire(at(5), 2, at(9))).toBe(1);
    expect(await store.expire(at(5), 2, at(9))).toBe(0);
    expect(await names()).toEqual(["kept"]);
    expect(await store.body(save("kept"))).toEqual(BODY);
    expect((await store.read(ALICE, "cards")).readers).toBeUndefined();
    expect((await store.read(ALICE, "other")).readers).toBeDefined();
    expect((await store.read(BOB, "cards")).deletedAll).toBeUndefined();
  });

  it("gives the listed objects oldest first, up to a time", async () => {
    await store.reserve("o2", at(2));
    await store.reserve("o1", at(1));
    await store.reserve("o1", at(5)); // already listed: keeps its first time
    expect(await store.garbage(10)).toEqual(["o1", "o2"]);
    expect(await store.garbage(1)).toEqual(["o1"]);
    expect(await store.garbage(10, at(2))).toEqual(["o1"]);
  });

  it("never gives a listed object that a save uses", async () => {
    await store.put(cold("main", "o1"), null, KEEP);
    await store.reserve("o1", at(1));
    await store.reserve("o2", at(1));
    expect(await store.garbage(10)).toEqual(["o2"]);
    expect(await store.garbage(10, at(2))).toEqual(["o2"]);
  });

  it("finds the objects of other saves, those after a given one first", async () => {
    await store.put(save("hot"), BODY, KEEP);
    for (const object of ["o1", "o2", "o3", "o4"])
      await store.put(cold(object, object), null, KEEP);
    expect(await store.objectsAfter("o2", 3)).toEqual(["o3", "o4", "o1"]);
    expect(await store.objectsAfter("o2", 1)).toEqual(["o3"]);
    expect(await store.objectsAfter("o4", 9)).toEqual(["o1", "o2", "o3"]);
  });
});
