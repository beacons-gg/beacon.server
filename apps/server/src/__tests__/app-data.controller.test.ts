import { createWallet, type Wallet } from "@beaconsgg/identity";
import type { ServerAccessLevel } from "@beaconsgg/protocol-types";
import { HttpException } from "@nestjs/common";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it } from "vitest";
import { AppDataController } from "../app-data/app-data.controller";
import type { ClientKeyRequest } from "../common/client-key";
import { NonceService } from "../common/nonce.service";
import { appDataHarness, deletion, HOST, readerList, type Sealed } from "./app-data-harness";
import { memoryNonces } from "./memory-stores";
import {
  rejectedWith,
  signedEnv,
  TEST_GAME,
  testBlocklist,
  testGameGate,
  testMemberList,
  testSignedRequestGate,
} from "./test-helpers";

const REQ: ClientKeyRequest = { ip: "203.0.113.7" };

let wallet: Wallet;
beforeEach(() => {
  wallet = createWallet();
});

function setup(
  opts: {
    blocked?: string[];
    revokedDevices?: string[];
    games?: string[];
    accessLevel?: ServerAccessLevel;
    enabled?: boolean;
  } = {},
) {
  const h = appDataHarness({ config: { enabled: opts.enabled ?? true } });
  const controller = new AppDataController(
    h.service,
    testSignedRequestGate({
      blocklist: testBlocklist(opts.blocked),
      revokedDevices: opts.revokedDevices ?? [],
      members: testMemberList({ accessLevel: opts.accessLevel ?? "open" }),
    }),
    new NonceService(memoryNonces(), { retentionMs: 600_000, writeLocked: false }, h.clock.now),
    testGameGate(opts.games),
  );
  return { h, controller, ...requests(controller) };
}

/** Each op as a client would send it, with what a case changes. */
interface Sent {
  nonce?: string;
  game?: string | null;
  host?: string;
}
const sign = (
  op: string,
  params: Record<string, unknown>,
  { nonce, game = TEST_GAME, host = HOST }: Sent,
) => signedEnv(wallet, op, { host, ...params }, nonce, game);

function requests(controller: AppDataController) {
  return {
    check: (sent: Sent = {}, params = {}) => controller.check(sign("appdata.check", params, sent)),
    fetch: (sent: Sent = {}, name = "main") =>
      controller.fetch(sign("appdata.fetch", { name }, sent)),
    put: ({ header, data }: Sealed, sent: Sent = {}, ifHash: string | null = null) =>
      controller.put(
        {
          env: sign("appdata.put", { header, ifHash }, sent),
          ...(data === undefined ? {} : { data }),
        },
        REQ,
      ),
    readers: (version: number, sent: Sent = {}) =>
      controller.readers(
        sign("appdata.readers", { readers: readerList(wallet, version) }, sent),
        REQ,
      ),
    deleteAll: (sent: Sent = {}) =>
      controller.delete(sign("appdata.delete", { all: true }, sent), REQ),
  };
}

const statusAndCode = (err: HttpException): [number, string] => [
  err.getStatus(),
  (err.getResponse() as { error: string }).error,
];
const refusal = async (run: () => unknown): Promise<[number, string]> =>
  statusAndCode(await rejectedWith(run));

describe("AppDataController", () => {
  it("takes a save, describes it and gives it back", async () => {
    const { h, put, check, fetch } = setup();
    const sealed = h.seal(wallet);
    expect((await put(sealed)).save.header).toEqual(sealed.header);
    expect((await check()).saves).toHaveLength(1);
    expect((await check({}, { names: ["other"] })).saves).toEqual([]);
    expect((await fetch()).data).toBe(sealed.data);
    expect((await fetch({}, "other")).save).toBeUndefined();
  });

  it("gives a stranger nothing of another account", async () => {
    const { h, put, check, fetch } = setup();
    await put(h.seal(wallet));
    wallet = createWallet();
    expect((await check()).saves).toEqual([]);
    expect((await fetch()).save).toBeUndefined();
  });

  it("stores the reader list and answers a check with it", async () => {
    const { readers, check } = setup();
    expect(await readers(1)).toEqual({ ok: true, version: 1 });
    expect((await check()).readers).toMatchObject({ version: 1 });
  });

  it("refuses a signature that does not verify", async () => {
    const { controller } = setup();
    const env = sign("appdata.check", {}, {});
    expect(await refusal(() => controller.check({ ...env, nonce: ulid() }))).toEqual([
      401,
      "badsig",
    ]);
  });

  it("names a field it doesn't know, in the upload and in the params", async () => {
    const { h, controller } = setup();
    const { header, data } = h.seal(wallet);
    const env = sign("appdata.put", { header, ifHash: null }, {});
    for (const [body, fields] of [
      [{ env, data, extra: 1 }, ["extra"]],
      [{ env: sign("appdata.put", { header, ifHash: null, later: 1 }, {}), data }, ["later"]],
    ] as const) {
      const err = await rejectedWith(() => controller.put(body, REQ));
      expect(err.getResponse()).toMatchObject({ error: "invalid", fields });
    }
  });

  it("needs ifHash on a save, so a client can't overwrite without saying what it replaces", async () => {
    const { h, controller } = setup();
    const { header, data } = h.seal(wallet);
    const upload = { env: sign("appdata.put", { header }, {}), data };
    expect(await refusal(() => controller.put(upload, REQ))).toEqual([400, "invalid"]);
  });
});

/** What each route says to one caller: `ok`, or the status and the code of its refusal. */
async function answers(app: ReturnType<typeof setup>) {
  const { h, check, fetch, put, readers, deleteAll } = app;
  const status = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run();
      return "ok";
    } catch (err) {
      if (err instanceof HttpException) return statusAndCode(err).join(" ");
      throw err;
    }
  };
  const record = async () =>
    (await h.store.read(wallet.account.did, TEST_GAME)).records[0]?.recordHash ?? null;
  // Straight into the store, so a caller who may not write has something to read and delete.
  await h.save(wallet);
  return {
    check: await status(() => check()),
    fetch: await status(() => fetch()),
    save: await status(async () => put(h.seal(wallet, { version: 2 }), {}, await record())),
    readers: await status(() => readers(1)),
    deleteOne: await status(async () => {
      return put(deletion(wallet, h.nowIso(), { version: 3 }), {}, await record());
    }),
    deleteAll: await status(() => deleteAll()),
  };
}

describe("who gets an answer", () => {
  it("takes everything from a player with a profile on an open server", async () => {
    expect(await answers(setup())).toEqual({
      check: "ok",
      fetch: "ok",
      save: "ok",
      readers: "ok",
      deleteOne: "ok",
      deleteAll: "ok",
    });
  });

  it("lets a blocked account read and delete its own data, and nothing else", async () => {
    expect(await answers(setup({ blocked: [wallet.account.did] }))).toEqual({
      check: "ok",
      fetch: "ok",
      save: "403 denied",
      readers: "403 denied",
      deleteOne: "ok",
      deleteAll: "ok",
    });
  });

  it("does the same for an account that is not a member", async () => {
    expect(await answers(setup({ accessLevel: "private" }))).toEqual({
      check: "ok",
      fetch: "ok",
      save: "403 notMember",
      readers: "403 notMember",
      deleteOne: "ok",
      deleteAll: "ok",
    });
  });

  it("does the same for a game the server no longer admits", async () => {
    expect(await answers(setup({ games: ["other-game"] }))).toEqual({
      check: "ok",
      fetch: "ok",
      save: "403 gameNotAdmitted",
      readers: "403 gameNotAdmitted",
      deleteOne: "ok",
      deleteAll: "ok",
    });
  });

  it("gives a revoked device nothing, since it is not the player", async () => {
    const all = await answers(setup({ revokedDevices: [wallet.device.did] }));
    expect(new Set(Object.values(all))).toEqual(new Set(["403 deviceRevoked"]));
  });

  it("answers 404 on every route while the feature is off", async () => {
    const all = await answers(setup({ enabled: false }));
    expect(new Set(Object.values(all))).toEqual(new Set(["404 unknownRoute"]));
  });
});

describe("what an envelope has to name", () => {
  it.each(["check", "fetch", "put", "readers", "deleteAll"] as const)(
    "%s needs a game and this server's own host",
    async (op) => {
      const app = setup();
      const send = (sent: Sent): Promise<unknown> => {
        if (op === "put") return app.put(app.h.seal(wallet), sent);
        if (op === "readers") return app.readers(1, sent);
        return app[op](sent);
      };
      expect(await refusal(() => send({ game: null }))).toEqual([403, "gameNotAdmitted"]);
      expect(await refusal(() => send({ host: "other.example" }))).toEqual([400, "invalid"]);
      await send({});
    },
  );
});

describe("a request sent twice", () => {
  it("refuses a read whose nonce was used, and leaves a failed one retryable", async () => {
    const { h, put, check, fetch } = setup();
    await put(h.seal(wallet));
    for (const read of [check, fetch]) {
      const nonce = ulid();
      await read({ nonce });
      expect(await refusal(() => read({ nonce }))).toEqual([409, "replayed"]);
    }
    const nonce = ulid();
    const storeRead = h.store.read.bind(h.store);
    h.store.read = () => Promise.reject(new Error("the database is restarting"));
    await expect(check({ nonce })).rejects.toThrow("restarting");
    h.store.read = storeRead;
    expect((await check({ nonce })).saves).toHaveLength(1);
  });

  it("answers the same put as the first time, since it names what it replaced", async () => {
    const { h, put } = setup();
    const sealed = h.seal(wallet);
    const nonce = ulid();
    const first = await put(sealed, { nonce });
    expect(await put(sealed, { nonce })).toEqual(first);
  });

  it("doesn't delete what the player saved after the first deletion of everything", async () => {
    const { h, put, check, deleteAll } = setup();
    await put(h.seal(wallet));
    const nonce = ulid();
    expect(await deleteAll({ nonce })).toEqual({ ok: true, deleted: 1 });
    await h.save(wallet, { version: 2 });
    expect(await deleteAll({ nonce })).toEqual({ ok: true, deleted: 1 });
    expect((await check()).saves).toHaveLength(1);
  });
});
