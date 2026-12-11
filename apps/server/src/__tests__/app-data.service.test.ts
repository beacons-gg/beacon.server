import { openAppData, sealAppData, signOpWithWallet, type Wallet } from "@beaconsgg/identity";
import {
  type AppDataHeader,
  type AppDataRefusal,
  appDataCheckResultSchema,
  appDataFetchResultSchema,
  appDataPutResultSchema,
  appDataRefusalSchema,
  type AppDataSaveHeader,
} from "@beaconsgg/protocol-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_DELETION_RECORDS, MAX_READER_LISTS, MAX_SAVES } from "../app-data/app-data.service";
import type { AppDataRecord } from "../stores/app-data-store";
import {
  appDataHarness,
  appDataRecordHash,
  CLIENT,
  createWallet,
  DAY,
  deletion,
  HOST,
  MINUTE,
  readerList,
  seal,
  TEST_GAME,
} from "./app-data-harness";
import { rejectedWith } from "./test-helpers";

/** Over the 128 KiB a hot save can have. */
const LARGE = 140_000;

let wallet: Wallet;
let h: ReturnType<typeof appDataHarness>;
beforeEach(() => {
  wallet = createWallet();
  h = appDataHarness();
});

const account = () => wallet.account.did;
const check = (names?: string[]) => h.service.check(account(), TEST_GAME, names);
const fetch = (name = "main") => h.service.fetch(account(), TEST_GAME, name);
const held = async (name = "main") =>
  (await h.store.read(account(), TEST_GAME)).records.find((r) => r.name === name);

/** The signed request to delete everything the account has here. */
const deleteEnv = () =>
  signOpWithWallet(wallet, {
    op: "appdata.delete",
    nonce: "n1",
    game: TEST_GAME,
    params: { host: HOST, all: true },
  });

/** The refusal a call is answered with: its status and its body, which core's schema has to take. */
async function refused(run: () => unknown): Promise<AppDataRefusal & { status: number }> {
  const err = await rejectedWith(run);
  return { status: err.getStatus(), ...appDataRefusalSchema.parse(err.getResponse()) };
}

/** Fill the store with a save that no client sealed, where only its numbers matter. */
function stored(name: string, over: Partial<AppDataRecord> = {}): Promise<void> {
  const record: AppDataRecord = {
    account: account(),
    game: TEST_GAME,
    name,
    header: { name } as unknown as AppDataHeader,
    recordHash: `record-${name}`,
    hash: `body-${name}`,
    size: 10,
    tier: "hot",
    archive: false,
    object: null,
    activeAt: h.nowIso(),
    usedAt: h.nowIso(),
    ...over,
  };
  return h.store.put(record, record.object === null ? Buffer.alloc(1) : null, 64);
}

describe("storing and reading a save", () => {
  it("gives back the save as the player's device sealed it, in replies core accepts", async () => {
    const sealed = sealAppData(wallet, {
      game: TEST_GAME,
      name: "main",
      version: 1,
      seen: [["install-1", 1]],
      savedAt: h.nowIso(),
      data: Buffer.from("my cards"),
    });
    const data = Buffer.from(sealed.body).toString("base64");
    const put = await h.put(wallet, { header: sealed.header, data });
    expect(appDataPutResultSchema.parse(put)).toEqual(put);
    expect(put.save).toEqual({
      header: sealed.header,
      tier: "hot",
      expiresAt: new Date(h.clock.now() + 730 * DAY * 1000).toISOString(),
    });
    expect(put.limits).toEqual({
      hotBytes: 131_072,
      saveBytes: 1_048_576,
      accountBytes: 4_194_304,
      saves: 4,
    });

    const checked = await check();
    expect(appDataCheckResultSchema.parse(checked)).toEqual(checked);
    expect(checked.saves).toEqual([put.save]);

    const fetched = await fetch();
    expect(appDataFetchResultSchema.parse(fetched)).toEqual(fetched);
    const body = Buffer.from(fetched.data ?? "", "base64");
    const opened = openAppData(wallet, fetched.save?.header as unknown as AppDataSaveHeader, body);
    expect(Buffer.from(opened).toString()).toBe("my cards");
  });

  it("describes only the saves asked for, and nothing for a name it doesn't hold", async () => {
    await h.save(wallet, { name: "main" });
    await h.save(wallet, { name: "replays" });
    expect((await check()).saves).toHaveLength(2);
    expect((await check(["replays", "other"])).saves.map((s) => s.header["name"])).toEqual([
      "replays",
    ]);
    expect(await fetch("other")).toEqual({ ok: true, limits: expect.any(Object) as unknown });
  });

  it("keeps accounts and games apart", async () => {
    const other = createWallet();
    await h.save(wallet);
    expect((await h.service.check(other.account.did, TEST_GAME)).saves).toEqual([]);
    expect((await h.service.check(account(), "other-game")).saves).toEqual([]);
  });

  it("refuses a request made out to another server, whatever the case of its name", async () => {
    expect(() => h.service.assertHost("TEST.Example")).not.toThrow();
    expect(await refused(() => h.service.assertHost("other.example"))).toMatchObject({
      status: 400,
      error: "invalid",
    });
  });
});

describe("what a write replaces", () => {
  it("answers the same record again as the first time, without counting a write", async () => {
    const sealed = h.seal(wallet);
    const first = await h.put(wallet, sealed, { ifHash: null });
    for (let i = 0; i < 5; i += 1) {
      expect(await h.put(wallet, sealed, { ifHash: null })).toEqual(first);
    }
  });

  it("replaces the record that ifHash names, and refuses a write that names another", async () => {
    const first = h.seal(wallet);
    await h.put(wallet, first, { ifHash: null });
    const second = h.seal(wallet, { version: 2 });
    for (const ifHash of [null, appDataRecordHash(second.header)]) {
      expect(await refused(() => h.put(wallet, second, { ifHash }))).toMatchObject({
        status: 409,
        error: "stale",
        save: { header: first.header, tier: "hot" },
      });
    }
    await h.put(wallet, second, { ifHash: appDataRecordHash(first.header) });
    expect((await check()).saves[0]?.header).toEqual(second.header);
  });

  it("refuses a write that names a record when the server holds nothing", async () => {
    const sealed = h.seal(wallet);
    const refusal = await refused(() =>
      h.put(wallet, sealed, { ifHash: appDataRecordHash(sealed.header) }),
    );
    expect(refusal).toMatchObject({ status: 409, error: "stale" });
    expect(refusal.save).toBeUndefined();
    expect(refusal.deletedAll).toBeUndefined();
  });

  it("lets one of two writes at the same moment win", async () => {
    const writes = [h.seal(wallet), h.seal(wallet)].map((s) => h.put(wallet, s, { ifHash: null }));
    const results = await Promise.allSettled(writes);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("what a header has to be", () => {
  it.each<[string, () => { header: AppDataHeader; data?: string }]>([
    ["another account's", () => h.seal(createWallet())],
    [
      "changed after it was signed",
      () => {
        const { header, data } = h.seal(wallet);
        return { header: { ...header, version: 9 } as AppDataHeader, data: data! };
      },
    ],
    [
      "signed more than five minutes ahead",
      () => seal(wallet, new Date(h.clock.now() + 301_000).toISOString()),
    ],
    ["for another body", () => ({ ...h.seal(wallet), data: h.seal(wallet).data! })],
    ["for a body that is missing", () => ({ header: h.seal(wallet).header })],
    ["a deletion with a body", () => ({ ...deletion(wallet, h.nowIso()), data: "AAAA" })],
  ])("refuses a header that is %s", async (_what, make) => {
    const { header, data } = make();
    const put = () =>
      h.service.put(account(), TEST_GAME, { host: HOST, header, ifHash: null }, data, CLIENT);
    expect(await refused(put)).toMatchObject({ status: 400, error: "invalid" });
    expect(await held()).toBeUndefined();
  });

  it("refuses a header for another game than the envelope's", async () => {
    const { header, data } = h.seal(wallet, { game: "other-game" });
    const put = () =>
      h.service.put(account(), TEST_GAME, { host: HOST, header, ifHash: null }, data, CLIENT);
    expect(await refused(put)).toMatchObject({ status: 400, error: "invalid" });
  });

  it("refuses a save that a revoked device signed, though another device sends it", async () => {
    h.revoked.add(wallet.device.did);
    expect(await refused(() => h.save(wallet))).toMatchObject({ status: 400, error: "invalid" });
  });

  it("takes a save written hours ago, as a phone that was offline sends", async () => {
    const before = new Date(h.clock.now() - 10 * DAY * 1000).toISOString();
    await h.put(wallet, seal(wallet, before));
    expect(await held()).toBeDefined();
  });

  it("refuses a body over the server's limit and says what the limit is", async () => {
    h.config.maxBytes = 1000;
    expect(await refused(() => h.save(wallet, { bytes: 1000 }))).toMatchObject({
      status: 413,
      error: "tooLarge",
      limit: 1000,
    });
    expect((await check()).limits).toMatchObject({ saveBytes: 1000, hotBytes: 1000 });
  });
});

describe("the account's profile", () => {
  it("refuses a save and a reader list without one, and says when the player removed it", async () => {
    h.standings.set(account(), "unknown");
    const unknown = await refused(() => h.save(wallet));
    expect(unknown).toMatchObject({ status: 404, error: "unknownProfile" });
    expect(unknown.removed).toBeUndefined();

    h.standings.set(account(), "removed");
    const list = readerList(wallet, 1);
    for (const write of [
      () => h.save(wallet),
      () => h.service.putReaders(account(), TEST_GAME, list, CLIENT),
    ]) {
      expect(await refused(write)).toMatchObject({
        status: 404,
        error: "unknownProfile",
        removed: true,
      });
    }
  });

  it("lets the owner read and delete without one", async () => {
    await h.save(wallet);
    h.standings.set(account(), "removed");
    expect((await fetch()).data).toBeDefined();
    await h.delete(wallet);
    expect((await held())?.hash).toBeNull();
  });
});

describe("deleting", () => {
  it("keeps the signed record of a deleted save and drops its body", async () => {
    const put = await h.save(wallet, { bytes: LARGE });
    expect(put.save.tier).toBe("cold");
    expect(h.blobs.size).toBe(1);
    const { save } = await h.delete(wallet);
    expect(save.header["deleted"]).toBe(true);
    await h.service.idle();
    expect(h.blobs.size).toBe(0);
    const fetched = await fetch();
    expect(fetched.save).toEqual(save);
    expect(fetched.data).toBeUndefined();
  });

  it("takes a deletion while the save's write limit is used up", async () => {
    for (let version = 1; version <= 3; version += 1) await h.save(wallet, { version });
    expect(await refused(() => h.save(wallet, { version: 4 }))).toMatchObject({ status: 429 });
    await h.delete(wallet, { version: 4 });
    expect((await held())?.hash).toBeNull();
  });

  it(`keeps ${MAX_DELETION_RECORDS} deletion records for one account, the newest`, async () => {
    for (let i = 0; i < MAX_DELETION_RECORDS; i += 1) {
      await stored(`d${String(i).padStart(2, "0")}`, { hash: null, size: 0 });
      h.clock.advanceSeconds(1);
    }
    await h.delete(wallet, { name: "last" });
    const { records } = await h.store.read(account(), TEST_GAME);
    expect(records).toHaveLength(MAX_DELETION_RECORDS);
    expect(records.map((r) => r.name)).toContain("last");
    expect(records.map((r) => r.name)).not.toContain("d00");
  });

  it("deletes every save of the account and keeps the envelope as the record of it", async () => {
    const other = createWallet();
    await h.save(other);
    await h.save(wallet, { bytes: LARGE });
    await h.save(wallet, { name: "two", game: "other-game" });
    const env = deleteEnv();
    expect(await h.service.deleteAll(account(), env, CLIENT)).toEqual({ ok: true, deleted: 2 });
    await h.service.idle();
    expect(h.blobs.size).toBe(0);
    for (const game of [TEST_GAME, "other-game"]) {
      const checked = await h.service.check(account(), game);
      expect(checked.saves).toEqual([]);
      expect(checked.deletedAll).toEqual(env);
    }
    expect((await h.service.check(other.account.did, TEST_GAME)).saves).toHaveLength(1);

    // A later save has to name the deletion, so a device that missed it can't undo it unknowingly.
    const next = h.seal(wallet, { version: 2 });
    expect(await refused(() => h.put(wallet, next, { ifHash: null }))).toMatchObject({
      status: 409,
      error: "stale",
      deletedAll: env,
    });
    await h.put(wallet, next, { ifHash: appDataRecordHash(env) });
    expect((await check()).saves).toHaveLength(1);
  });
});

describe("reader lists", () => {
  const putReaders = (version: number, game = TEST_GAME) =>
    h.service.putReaders(account(), game, readerList(wallet, version, game), CLIENT);

  it("stores the list with the highest version and answers a check with it", async () => {
    expect(await putReaders(1)).toEqual({ ok: true, version: 1 });
    expect(await putReaders(3)).toEqual({ ok: true, version: 3 });
    expect((await check()).readers).toMatchObject({ version: 3 });
    expect(await refused(() => putReaders(2))).toMatchObject({
      status: 409,
      error: "stale",
      readers: { version: 3 },
    });
  });

  it("answers the same list again as stored", async () => {
    const list = readerList(wallet, 2);
    const put = () => h.service.putReaders(account(), TEST_GAME, list, CLIENT);
    await put();
    expect(await put()).toEqual({ ok: true, version: 2 });
  });

  it("refuses a list that the account's root didn't sign for this game", async () => {
    for (const list of [
      readerList(createWallet(), 1),
      readerList(wallet, 1, "other-game"),
      { ...readerList(wallet, 1), version: 2 },
    ]) {
      const put = () => h.service.putReaders(account(), TEST_GAME, list, CLIENT);
      expect(await refused(put)).toMatchObject({ status: 400, error: "invalid" });
    }
  });

  it(`keeps lists for ${MAX_READER_LISTS} games of one account`, async () => {
    const list = readerList(wallet, 1);
    for (let i = 0; i < MAX_READER_LISTS; i += 1) {
      await h.store.putReaders(account(), `game-${i}`, { list, activeAt: h.nowIso() });
    }
    expect(await refused(() => putReaders(1))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
    expect(await putReaders(2, "game-0")).toEqual({ ok: true, version: 2 });
  });
});

describe("the account's limits", () => {
  it("takes 4 saves for one game, and a new one after a deletion", async () => {
    for (const name of ["a", "b", "c", "d"]) await h.save(wallet, { name });
    expect(await refused(() => h.save(wallet, { name: "e" }))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
    await h.save(wallet, { name: "a", version: 2 });
    await h.delete(wallet, { name: "a", version: 3 });
    await h.save(wallet, { name: "e" });
  });

  it(`takes ${MAX_SAVES} saves over every game`, async () => {
    for (let i = 0; i < MAX_SAVES; i += 1) await stored("main", { game: `game-${i}` });
    expect(await refused(() => h.save(wallet))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
  });

  it("holds an account to its total, and lets a save that gets no larger through", async () => {
    h.config.accountBytes = 20_000;
    await h.save(wallet, { name: "a", bytes: 9000 });
    await h.save(wallet, { name: "b", bytes: 9000 });
    expect(await refused(() => h.save(wallet, { name: "c", bytes: 9000 }))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
    // An operator lowered the setting: the player can still save what they have.
    h.config.accountBytes = 5000;
    await h.save(wallet, { name: "a", version: 2, bytes: 9000 });
    expect(
      await refused(() => h.save(wallet, { name: "a", version: 3, bytes: 9500 })),
    ).toMatchObject({ status: 413 });
  });
});

describe("how often a save can be written", () => {
  it("takes 3 writes of a hot save in 3 minutes, and says when there is room again", async () => {
    await h.save(wallet, { version: 1 });
    h.clock.advanceSeconds(30);
    expect((await h.save(wallet, { version: 2 })).save.nextWriteAt).toBeUndefined();
    const third = await h.save(wallet, { version: 3 });
    const until = new Date(h.clock.now() + 150_000).toISOString();
    expect(third.save.nextWriteAt).toBe(until);
    expect((await check()).saves[0]?.nextWriteAt).toBe(until);

    const refusal = await refused(() => h.save(wallet, { version: 4 }));
    expect(refusal).toMatchObject({ status: 429, error: "rateLimited", retryAfter: 150 });
    expect(refusal.overHotBytes).toBeUndefined();
    // Another save of the same player has its own limit.
    await h.save(wallet, { name: "other" });

    h.clock.advanceSeconds(150);
    expect((await check()).saves[0]?.nextWriteAt).toBeUndefined();
    await h.save(wallet, { version: 4 });
  });

  it("takes 3 writes of a cold save in 30 minutes, and says how far it is over the hot limit", async () => {
    for (let version = 1; version <= 3; version += 1) {
      await h.save(wallet, { version, bytes: LARGE });
    }
    const refusal = await refused(() => h.save(wallet, { version: 4, bytes: LARGE }));
    expect(refusal).toMatchObject({ status: 429, retryAfter: 30 * MINUTE });
    const size = (await held())?.size ?? 0;
    expect(refusal.overHotBytes).toBeGreaterThan(size - 131_072 - 50);
    // A smaller save of the same name is a hot one, which has room.
    await h.save(wallet, { version: 4 });
  });

  it("doesn't count a write it refused", async () => {
    for (let version = 1; version <= 3; version += 1) await h.save(wallet, { version });
    for (let i = 0; i < 3; i += 1) await refused(() => h.save(wallet, { version: 4 }));
    h.clock.advanceSeconds(3 * MINUTE);
    for (let version = 4; version <= 6; version += 1) await h.save(wallet, { version });
  });

  it("holds an account to 30 hot writes in 3 minutes over every save", async () => {
    let writes = 0;
    const write = async (): Promise<unknown> => {
      writes += 1;
      const slot = Math.floor((writes - 1) / 3);
      const game = `game-${Math.floor(slot / 4)}`;
      return h.save(wallet, { game, name: `s${slot % 4}`, version: writes });
    };
    for (let i = 0; i < 30; i += 1) await write();
    expect(await refused(write)).toMatchObject({ status: 429, retryAfter: 3 * MINUTE });
  });
});

describe("new accounts from one address", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes a limited number, and leaves known accounts alone", async () => {
    vi.stubEnv("BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_MAX", "2");
    h = appDataHarness();
    await h.save(wallet);
    await h.save(createWallet());
    const third = createWallet();
    for (const write of [() => h.save(third), () => h.delete(third)]) {
      expect(await refused(write)).toMatchObject({
        status: 429,
        error: "rateLimited",
        retryAfter: 3600,
      });
    }
    await h.save(wallet, { version: 2 });
    await h.save(third, {}, { client: "198.51.100.4" });
    h.clock.advanceSeconds(3600);
    await h.save(createWallet());
  });
});

describe("a write the server fails to store", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("counts against no limit, so the same save can be sent again", async () => {
    vi.stubEnv("BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_MAX", "1");
    h = appDataHarness();
    const { put: upload } = h.blob;
    const { put: store, putReaders, deleteAll } = h.store;
    const fails = () => Promise.reject(new Error("no answer"));
    const list = readerList(wallet, 1);
    Object.assign(h.store, { putReaders: fails, deleteAll: fails });
    for (let i = 0; i < 4; i += 1) {
      h.blob.put = fails;
      await expect(h.save(wallet, { bytes: LARGE })).rejects.toThrow("no answer");
      h.blob.put = upload;
      h.store.put = fails;
      await expect(h.save(wallet, { bytes: LARGE })).rejects.toThrow("no answer");
      h.store.put = store;
      const readers = h.service.putReaders(account(), TEST_GAME, list, CLIENT);
      await expect(readers).rejects.toThrow("no answer");
      await expect(h.service.deleteAll(account(), deleteEnv(), CLIENT)).rejects.toThrow(
        "no answer",
      );
    }
    Object.assign(h.store, { putReaders, deleteAll });
    for (let version = 1; version <= 3; version += 1) {
      await h.save(wallet, { version, bytes: LARGE });
    }
  });
});

describe("a lock that takes hold while a request is under way", () => {
  it("refuses a write that was waiting or uploading, so a final backup misses none", async () => {
    const { put: upload } = h.blob;
    const list = readerList(wallet, 1);
    const waiting: ReturnType<typeof rejectedWith>[] = [];
    h.blob.put = async (...args) => {
      await upload(...args);
      waiting.push(
        rejectedWith(() => h.service.putReaders(account(), TEST_GAME, list, CLIENT)),
        rejectedWith(() => h.service.deleteAll(account(), deleteEnv(), CLIENT)),
      );
      h.config.writeLocked = true;
    };
    const uploading = await rejectedWith(() => h.save(wallet, { bytes: LARGE }));
    expect(waiting).toHaveLength(2);
    for (const err of [uploading, ...(await Promise.all(waiting))]) {
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toMatchObject({ error: "writeLocked", retryAfter: 60 });
    }
    expect((await h.store.usage(account())).known).toBe(false);

    h.blob.put = upload;
    h.config.writeLocked = false;
    for (let version = 1; version <= 3; version += 1) {
      await h.save(wallet, { version, bytes: LARGE });
    }
  });

  it("doesn't warm a save up that a fetch was reading", async () => {
    await h.save(wallet, {}, { use: "archive" });
    const record = (await held())!;
    await h.store.put({ ...record, archive: false }, null, 64);
    h.config.writeLocked = true;
    expect((await fetch()).save).toMatchObject({ tier: "cold" });
    h.config.writeLocked = false;
    expect((await fetch()).save).toMatchObject({ tier: "hot", movedFrom: "cold" });
  });
});

describe("hot and cold", () => {
  it("keeps a small save in the database and a large one in the bucket", async () => {
    await h.save(wallet, { name: "small" });
    const { save } = await h.save(wallet, { name: "large", bytes: LARGE });
    expect(save).toMatchObject({ tier: "cold" });
    expect(save.movedFrom).toBeUndefined();
    const large = await held("large");
    expect([...h.blobs.keys()]).toEqual([large?.object]);
    // Never the content hash: the same bytes uploaded by someone else would share the object.
    expect(large?.object).not.toBe(large?.hash);
    expect([...h.store.bodies.keys()]).toHaveLength(1);
    expect(Buffer.from((await fetch("large")).data ?? "", "base64")).toHaveLength(large!.size);
  });

  it("says when a write moved the save, either way", async () => {
    await h.save(wallet);
    const grown = await h.save(wallet, { version: 2, bytes: LARGE });
    expect(grown.save).toMatchObject({ tier: "cold", movedFrom: "hot" });
    const shrunk = await h.save(wallet, { version: 3 });
    expect(shrunk.save).toMatchObject({ tier: "hot", movedFrom: "cold" });
    expect((await check()).saves[0]?.movedFrom).toBeUndefined();
    await h.service.idle();
    expect(h.blobs.size).toBe(0);
  });

  it("archives a small save when the game asks, and leaves it cold when it is read", async () => {
    const { save } = await h.save(wallet, {}, { use: "archive" });
    expect(save.tier).toBe("cold");
    expect((await fetch()).save).toMatchObject({ tier: "cold" });
    expect((await held())?.tier).toBe("cold");
  });

  it("moves a save nobody used for 30 days to the bucket, and back when it is read", async () => {
    await h.save(wallet);
    const { data } = await fetch();
    h.clock.advanceSeconds(29 * DAY);
    await h.service.sweep();
    expect((await held())?.tier).toBe("hot");
    h.clock.advanceSeconds(2 * DAY);
    await h.service.sweep();
    expect(await held()).toMatchObject({ tier: "cold", object: expect.any(String) as unknown });
    expect(h.store.bodies.size).toBe(0);
    expect((await check()).saves[0]).toMatchObject({ tier: "cold" });

    const fetched = await fetch();
    expect(fetched.data).toBe(data);
    expect(fetched.save).toMatchObject({ tier: "hot", movedFrom: "cold" });
    expect(await held()).toMatchObject({ tier: "hot", object: null });
    await h.service.idle();
    expect(h.blobs.size).toBe(0);
    expect((await fetch()).save?.movedFrom).toBeUndefined();
  });

  it("keeps a save that is only checked alive, but not hot", async () => {
    await h.save(wallet);
    for (let i = 0; i < 4; i += 1) {
      h.clock.advanceSeconds(10 * DAY);
      await check();
    }
    await h.service.sweep();
    expect(await held()).toMatchObject({ tier: "cold", activeAt: h.nowIso() });
  });

  it("leaves every body in the database on a server with no bucket, and moves nothing", async () => {
    h = appDataHarness({ bucket: false });
    await h.save(wallet);
    const { save } = await h.save(wallet, { name: "large", bytes: LARGE });
    expect(save.tier).toBe("cold");
    expect((await held("large"))?.object).toBeNull();
    expect((await fetch("large")).data).toBeDefined();
    h.clock.advanceSeconds(60 * DAY);
    await h.service.sweep();
    expect((await held())?.tier).toBe("hot");
  });

  it("moves cold bodies out of the database once the server has a bucket", async () => {
    await stored("large", { tier: "cold", size: LARGE });
    await h.service.sweep();
    expect((await held("large"))?.object).not.toBeNull();
    expect(h.store.bodies.size).toBe(0);
  });

  it("doesn't move a save that was written since the pass read it", async () => {
    await h.save(wallet);
    h.clock.advanceSeconds(31 * DAY);
    const put = h.blob.put.bind(h.blob);
    h.blob.put = async (...args) => {
      h.blob.put = put;
      // Another process on the same database, since this one's writes wait for the move.
      await stored("main", { recordHash: "newer" });
      return put(...args);
    };
    await h.service.sweep();
    expect(await held()).toMatchObject({ tier: "hot", recordHash: "newer" });
    expect(h.store.bodies.size).toBe(1);
    await h.service.idle();
    expect(h.blobs.size).toBe(0);
  });
});

describe("the limits of the whole server", () => {
  const kib = (n: number): number => n * 1024;

  it("puts a save in the bucket when the hot saves are at their limit", async () => {
    h = appDataHarness({ config: { hotLimitBytes: kib(10) } });
    await stored("a", { size: kib(9) });
    expect((await h.save(wallet, { bytes: kib(2) })).save.tier).toBe("cold");
    // A save that gets no larger stays where it is.
    await stored("main", { size: kib(1) });
    expect((await h.save(wallet, { version: 2, bytes: 500 })).save.tier).toBe("hot");
  });

  it("refuses it on a server with no bucket", async () => {
    h = appDataHarness({ bucket: false, config: { hotLimitBytes: kib(10) } });
    await stored("a", { size: kib(9) });
    expect(await refused(() => h.save(wallet, { bytes: kib(2) }))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
  });

  it("makes room above 90% by moving out the saves unused for longest, down to 80%", async () => {
    h = appDataHarness({ config: { hotLimitBytes: kib(100) } });
    for (let i = 0; i < 8; i += 1) {
      await stored(`s${i}`, { game: `game-${i}`, size: kib(11) });
      h.clock.advanceSeconds(1);
    }
    await h.save(wallet, { bytes: kib(1) });
    await h.service.idle();
    expect((await h.store.totals()).hotBytes).toBeLessThan(kib(90));
    expect(h.blobs.size).toBe(0);

    await h.save(wallet, { name: "two", bytes: kib(2) });
    await h.service.idle();
    const { hotBytes } = await h.store.totals();
    expect(hotBytes).toBeLessThanOrEqual(kib(80));
    expect(hotBytes).toBeGreaterThan(kib(69));
    const cold = [...h.store.saves.values()].filter((r) => r.tier === "cold").map((r) => r.game);
    expect(cold).toEqual(["game-0", "game-1"]);
  });

  it("makes room in the hourly pass on a server that is over its limit already", async () => {
    h = appDataHarness({ config: { hotLimitBytes: kib(100) } });
    for (let i = 0; i < 12; i += 1) {
      await stored(`s${i}`, { game: `game-${i}`, size: kib(11) });
      h.clock.advanceSeconds(1);
    }
    // Nothing hot fits any more, so no write starts the work.
    expect((await h.save(wallet, { bytes: kib(1) })).save.tier).toBe("cold");
    await h.service.idle();
    expect((await h.store.totals()).hotBytes).toBe(kib(132));

    await h.service.sweep();
    expect((await h.store.totals()).hotBytes).toBe(kib(77));
    expect((await h.save(wallet, { name: "two", bytes: kib(1) })).save.tier).toBe("hot");
  });

  it("doesn't warm a save up when that would push others out", async () => {
    h = appDataHarness({ config: { hotLimitBytes: kib(100) } });
    await h.save(wallet, { bytes: kib(5) });
    h.clock.advanceSeconds(31 * DAY);
    await h.service.sweep();
    await stored("a", { game: "other-game", size: kib(88) });
    expect((await fetch()).save).toMatchObject({ tier: "cold" });
  });

  it("refuses a cold save when storage is full, and takes one that gets no larger", async () => {
    const first = await h.save(wallet, { bytes: LARGE });
    expect(first.save.tier).toBe("cold");
    h.world.storageLimit = LARGE;
    await h.save(wallet, { version: 2, bytes: LARGE });
    expect(await refused(() => h.save(wallet, { name: "two", bytes: LARGE }))).toMatchObject({
      status: 413,
      error: "quotaExceeded",
    });
    // Hot saves have a limit of their own.
    await h.save(wallet, { name: "small" });
    h.clock.advanceSeconds(31 * DAY);
    await h.service.sweep();
    expect((await held("small"))?.tier).toBe("hot");
  });
});

describe("retention", () => {
  it("removes what nobody touched for the retention time, and a check keeps it", async () => {
    await h.save(wallet, { bytes: LARGE });
    h.clock.advanceSeconds(700 * DAY);
    await check();
    h.clock.advanceSeconds(700 * DAY);
    await h.service.sweep();
    expect(await held()).toBeDefined();
    h.clock.advanceSeconds(31 * DAY);
    await h.service.sweep();
    expect(await held()).toBeUndefined();
    h.clock.advanceSeconds(2 * 3600);
    await h.service.sweep();
    expect(h.blobs.size).toBe(0);
  });

  it("keeps every save at 0 days, and then promises no date", async () => {
    h.config.retentionDays = 0;
    expect((await h.save(wallet)).save.expiresAt).toBeUndefined();
    h.clock.advanceSeconds(5000 * DAY);
    await h.service.sweep();
    expect(await held()).toBeDefined();
  });

  it("writes an account's dates once a day however often the game checks", async () => {
    await h.save(wallet);
    const touch = vi.spyOn(h.store, "touch");
    for (let i = 0; i < 5; i += 1) await check();
    await fetch();
    expect(touch).not.toHaveBeenCalled();
    h.clock.advanceSeconds(DAY);
    const { saves } = await check();
    expect(saves[0]?.expiresAt).toBe(new Date(h.clock.now() + 730 * DAY * 1000).toISOString());
    await check();
    expect(touch).toHaveBeenCalledTimes(1);
  });
});

describe("objects in the bucket", () => {
  it("deletes the object a write replaced, but not while a backup is copying files", async () => {
    await h.save(wallet, { bytes: LARGE });
    await h.save(wallet, { version: 2, bytes: LARGE });
    await h.service.idle();
    expect([...h.blobs.keys()]).toEqual([(await held())?.object]);

    h.world.filesInUse = true;
    await h.save(wallet, { version: 3, bytes: LARGE });
    h.clock.advanceSeconds(2 * 3600);
    await h.service.sweep();
    expect(h.blobs.size).toBe(2);
    h.world.filesInUse = false;
    await h.service.sweep();
    expect([...h.blobs.keys()]).toEqual([(await held())?.object]);
  });

  it("stops between two objects when a backup starts", async () => {
    for (const name of ["a", "b", "c"]) await h.save(wallet, { name, bytes: LARGE });
    h.world.filesInUse = true;
    for (const name of ["a", "b", "c"]) await h.save(wallet, { name, version: 2, bytes: LARGE });
    h.clock.advanceSeconds(2 * 3600);
    h.world.filesInUse = false;
    const remove = h.blob.delete.bind(h.blob);
    h.blob.delete = async (...args) => {
      await remove(...args);
      h.world.filesInUse = true;
    };
    expect(h.blobs.size).toBe(6);
    await h.service.sweep();
    expect(h.blobs.size).toBe(5);
  });

  it("keeps the old save when an upload fails, and cleans up what it left", async () => {
    await h.save(wallet, { bytes: LARGE });
    const before = await held();
    const put = h.blob.put.bind(h.blob);
    h.blob.put = async (...args) => {
      await put(...args);
      throw new Error("the connection was reset");
    };
    await expect(h.save(wallet, { version: 2, bytes: LARGE })).rejects.toThrow("reset");
    expect(await held()).toEqual(before);
    expect(h.blobs.size).toBe(2);

    // Too young to be anything but an upload that is still going on.
    await h.service.sweep();
    expect(h.blobs.size).toBe(2);
    h.clock.advanceSeconds(3601);
    await h.service.sweep();
    expect([...h.blobs.keys()]).toEqual([before?.object]);
  });

  it("drops a save whose object is gone, so that a device puts it back", async () => {
    await h.save(wallet, { bytes: LARGE });
    await h.save(createWallet(), { bytes: LARGE });
    h.blobs.delete((await held())!.object!);
    expect((await fetch()).save).toBeUndefined();
    expect((await check()).saves).toEqual([]);
    await h.save(wallet, { version: 2, bytes: LARGE });
  });

  it("keeps the save when the bucket may be the wrong one", async () => {
    await h.save(wallet, { bytes: LARGE });
    await h.save(createWallet(), { bytes: LARGE });
    h.blobs.clear();
    await expect(fetch()).rejects.toThrow("BEACON_MEDIA_S3_*");
    // One written since is there. The other one still isn't.
    await h.save(createWallet(), { bytes: LARGE });
    await expect(fetch()).rejects.toThrow("BEACON_MEDIA_S3_*");
    expect(await held()).toBeDefined();
  });

  it("keeps the only save there is, since nothing tells whether the bucket is the right one", async () => {
    await h.save(wallet, { bytes: LARGE });
    h.blobs.clear();
    await expect(fetch()).rejects.toThrow("BEACON_MEDIA_S3_*");
    expect(await held()).toBeDefined();
  });

  it("keeps the save when the bucket doesn't answer", async () => {
    await h.save(wallet, { bytes: LARGE });
    h.blob.read = () => Promise.reject(new Error("503 Slow Down"));
    await expect(fetch()).rejects.toThrow("503");
    expect(await held()).toBeDefined();
  });

  it("keeps the save when the server lost its bucket setting", async () => {
    h = appDataHarness({ bucket: false });
    await stored("main", { tier: "cold", size: LARGE, object: "o1" });
    await expect(fetch()).rejects.toThrow("BEACON_MEDIA_BACKEND");
    expect(await held()).toBeDefined();
  });

  it("changes nothing in the background while the server is locked or the feature is off", async () => {
    await h.save(wallet);
    h.clock.advanceSeconds(1000 * DAY);
    for (const off of [{ writeLocked: true }, { writeLocked: false, enabled: false }]) {
      Object.assign(h.config, off);
      await h.service.sweep();
      expect((await held())?.tier).toBe("hot");
    }
  });

  it("logs a background failure and goes on", async () => {
    await h.save(wallet, { bytes: LARGE });
    h.blob.delete = () => Promise.reject(new Error("no such bucket"));
    const { save } = await h.save(wallet, { version: 2 });
    expect(save.tier).toBe("hot");
    await h.service.idle();
  });
});
