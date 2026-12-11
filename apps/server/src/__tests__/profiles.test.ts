import {
  authorizeDevice,
  buildProfile,
  buildProfileRemoval,
  createAccount,
  createDevice,
  signUtf8,
  verifyProfile,
} from "@beaconsgg/identity";
import {
  canonicalJson,
  MAX_PROFILE_BYTES,
  MAX_PROFILE_REMOVAL_BYTES,
  profileBytes,
  type DidKey,
} from "@beaconsgg/protocol-types";
import { HttpStatus } from "@nestjs/common";
import { beforeEach, describe, expect, it } from "vitest";
import { ProfilesController } from "../profiles/profiles.controller";
import { ProfilesService } from "../profiles/profiles.service";
import { memoryProfiles } from "./memory-stores";
import { rejectedWith, testBlocklist } from "./test-helpers";
import type { ProfileStore } from "../stores/profile-store";

const ISSUED = "2026-06-29T00:00:00Z";
const HOST = "beacon.example";

/** The controller over `svc` (a fresh in-memory registry by default), serving `HOST`. */
const controllerFor = (svc = new ProfilesService(testBlocklist())) =>
  new ProfilesController(svc, { host: HOST });

/** A resolvable gate + a full-microtask flush, for the concurrency test below. */
function makeGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("ProfilesService (revocation registry)", () => {
  let svc: ProfilesService;
  beforeEach(() => {
    svc = new ProfilesService(testBlocklist()); // no store -> pure in-memory registry
  });

  it("accepts a profile, enforces revocation, and rejects a rollback", async () => {
    const account = createAccount();
    const phone = createDevice();
    const laptop = createDevice();
    const devices = [
      { did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) },
      { did: laptop.did, auth: authorizeDevice(account, laptop.did, { issued: ISSUED }) },
    ];
    const v1 = buildProfile(account, { version: 1, devices });
    const v2 = buildProfile(account, { version: 2, devices, revoked: [phone.did] });

    expect(await svc.publish(v1)).toMatchObject({ ok: true });
    expect(svc.isRevoked(account.did, phone.did)).toBe(false); // not revoked at v1

    expect(await svc.publish(v2)).toMatchObject({ ok: true });
    expect(svc.isRevoked(account.did, phone.did)).toBe(true); // revoked at v2
    expect(svc.isRevoked(account.did, laptop.did)).toBe(false);

    // A replay of the pre-revocation v1 is stale — revocation can't be rolled back.
    expect(await svc.publish(v1)).toEqual({ ok: false, error: "stale", version: 2 });
    expect(svc.isRevoked(account.did, phone.did)).toBe(true);

    // No profile on file for an account -> best-effort "not revoked".
    expect(svc.isRevoked("did:key:z6MkStranger", phone.did)).toBe(false);
  });

  it("serializes concurrent publishes for one account so durable writes stay ordered", async () => {
    const account = createAccount();
    const phone = createDevice();
    const devices = [
      { did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) },
    ];
    const v1 = buildProfile(account, { version: 1, devices });
    const v2 = buildProfile(account, { version: 2, devices, revoked: [phone.did] });

    // A store whose durable `put` blocks on a per-version gate, recording apply order at completion.
    const applied: number[] = [];
    const gates: Record<number, { promise: Promise<void>; resolve: () => void }> = {
      1: makeGate(),
      2: makeGate(),
    };
    const store: ProfileStore = {
      all: () => Promise.resolve([]),
      put: async (p) => {
        await gates[p.version]?.promise;
        applied.push(p.version);
      },
      count: () => Promise.resolve(0),
    };
    const svc = new ProfilesService(testBlocklist(), store);

    const pubV1 = svc.publish(v1);
    const pubV2 = svc.publish(v2);
    await flush(); // v1 holds the per-account lock, parked in put(1); v2 waits for the lock

    // Release v2's durable write FIRST. Under the lock, publish(v2) hasn't called put yet — so v1
    // still commits before v2. WITHOUT the lock, v2 would apply first and the store would end on v1.
    gates[2]!.resolve();
    gates[1]!.resolve();
    expect(await Promise.all([pubV1, pubV2])).toMatchObject([{ ok: true }, { ok: true }]);

    expect(applied).toEqual([1, 2]); // ordered despite releasing v2 first
    expect(svc.isRevoked(account.did, phone.did)).toBe(true); // ended on v2's revocation
  });

  it("rejects a tampered profile as invalid", async () => {
    const account = createAccount();
    const phone = createDevice();
    const v1 = buildProfile(account, {
      version: 1,
      devices: [{ did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) }],
    });
    expect(await svc.publish({ ...v1, version: 5 })).toEqual({ ok: false, error: "invalid" });
  });

  it("refuses a blocked account's publish, and only once the doc's own signature has verified", async () => {
    const account = createAccount();
    const phone = createDevice();
    const devices = [
      { did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) },
    ];
    const v1 = buildProfile(account, { version: 1, devices });
    const blocked = new ProfilesService(testBlocklist([account.did]));

    // A tampered doc is `invalid`, NOT `denied`: the id is only worth testing once `acceptProfile`
    // has verified the self-signature, so the block check sits behind it rather than at the boundary,
    // where `profile.id` would still be a claim anyone could put in a body.
    expect(await blocked.publish({ ...v1, version: 5 })).toEqual({ ok: false, error: "invalid" });

    expect(await blocked.publish(v1)).toEqual({ ok: false, error: "denied" });
    // Refused before either write, so the registry never took the doc.
    expect(blocked.get(account.did)).toBeUndefined();
  });

  it("takes a blocked account's revocations, and nothing else of its profile", async () => {
    const [account, phone, lost] = [createAccount(), createDevice(), createDevice()];
    const devices = [phone, lost].map(({ did }) => ({
      did,
      auth: authorizeDevice(account, did, { issued: ISSUED }),
    }));
    const store = memoryProfiles();
    const v1 = buildProfile(account, { version: 1, devices });
    await new ProfilesService(testBlocklist(), store).publish(v1);
    const blocked = new ProfilesService(testBlocklist([account.did]), store);
    await blocked.onModuleInit();

    const v2 = buildProfile(account, { version: 2, devices: [devices[0]!], revoked: [lost.did] });
    expect(await blocked.publish(v2)).toEqual({ ok: false, error: "denied" });
    expect(blocked.get(account.did)).toEqual(v1);
    expect(blocked.isRevoked(account.did, lost.did)).toBe(true);
    expect(blocked.isRevoked(account.did, phone.did)).toBe(false);

    // Kept across a restart, and once the account is unblocked and publishes again.
    const unblocked = new ProfilesService(testBlocklist(), store);
    await unblocked.onModuleInit();
    const v3 = buildProfile(account, { version: 3, devices: [] });
    expect(await unblocked.publish(v3)).toMatchObject({ ok: true });
    expect(unblocked.isRevoked(account.did, lost.did)).toBe(true);
  });

  it("keeps no revocation of a blocked account it holds nothing of", async () => {
    const [account, lost, store] = [createAccount(), createDevice(), memoryProfiles()];
    const blocked = new ProfilesService(testBlocklist([account.did]), store);
    const profile = buildProfile(account, { version: 1, devices: [], revoked: [lost.did] });
    expect(await blocked.publish(profile)).toEqual({ ok: false, error: "denied" });
    expect(await store.all()).toEqual([]);
  });

  it("keeps a limited number of revoked devices, and never drops one for a new one", async () => {
    const [account, lost, late] = [createAccount(), createDevice(), createDevice()];
    const store = memoryProfiles();
    const old = Array.from({ length: 4095 }, (_, i) => `did:key:zOld${i}` as const);
    await store.put({ id: account.did, version: 1, keptRevoked: old });
    const full = new ProfilesService(testBlocklist(), store);
    await full.onModuleInit();
    const revoked = [lost.did, late.did];
    await full.publish(buildProfile(account, { version: 2, devices: [], revoked }));
    await full.publish(buildProfile(account, { version: 3, devices: [] }));
    expect((await store.all())[0]?.keptRevoked).toEqual([...old, lost.did]);
  });

  it("keeps a list that an earlier release stored over the limit", async () => {
    const [account, store] = [createAccount(), memoryProfiles()];
    const old = Array.from({ length: 5000 }, (_, i) => `did:key:zOld${i}` as const);
    await store.put({ id: account.did, version: 1, keptRevoked: old });
    const full = new ProfilesService(testBlocklist(), store);
    await full.onModuleInit();
    await full.publish(buildProfile(account, { version: 2, devices: [] }));
    expect((await store.all())[0]?.keptRevoked).toEqual(old);
  });

  it("keeps a revocation that a later profile leaves out, also across a restart", async () => {
    const account = createAccount();
    const [lost, phone] = [createDevice(), createDevice()];
    const devices = [lost, phone].map(({ did }) => ({ did, auth: authorizeDevice(account, did) }));
    const store = memoryProfiles();
    const svc = new ProfilesService(testBlocklist(), store);
    const publish = (version: number, revoked: DidKey[]) =>
      svc.publish(buildProfile(account, { version, devices, revoked }));
    await publish(1, [lost.did]);
    // An app that rebuilt the profile from an old copy, which still lists the lost phone.
    expect(await publish(2, [])).toMatchObject({ ok: true });
    expect(svc.isRevoked(account.did, lost.did)).toBe(true);
    expect(svc.isRevoked(account.did, phone.did)).toBe(false);
    await publish(3, [phone.did]);
    await publish(4, [lost.did]);

    const again = new ProfilesService(testBlocklist(), store);
    await again.onModuleInit();
    for (const { did } of [lost, phone]) expect(again.isRevoked(account.did, did)).toBe(true);
    expect(svc.get(account.did)?.version).toBe(4);
  });

  it("persists revocation across a restart (a fresh service on the same store stays revoked)", async () => {
    // The store's own durability, JSONB included, is profile-store.test.ts; this is the service's
    // half: a fresh service rehydrates from whatever the store holds.
    const store = memoryProfiles();
    const account = createAccount();
    const phone = createDevice();
    const devices = [
      { did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) },
    ];
    const v1 = buildProfile(account, { version: 1, devices });
    const v2 = buildProfile(account, { version: 2, devices, revoked: [phone.did] });

    const svc1 = new ProfilesService(testBlocklist(), store);
    await svc1.onModuleInit();
    expect(await svc1.publish(v1)).toMatchObject({ ok: true });
    expect(await svc1.publish(v2)).toMatchObject({ ok: true }); // revoke the phone at v2
    expect(svc1.isRevoked(account.did, phone.did)).toBe(true);

    // "restart": a new service over the same store rehydrates from it.
    const svc2 = new ProfilesService(testBlocklist(), store);
    await svc2.onModuleInit();
    expect(svc2.isRevoked(account.did, phone.did)).toBe(true); // revocation survived
    // …and the high-water survived too: a replay of the pre-revocation v1 is still stale.
    expect(await svc2.publish(v1)).toEqual({ ok: false, error: "stale", version: 2 });
  });
});

/** `body` signed by `account`'s root and off the wire, as the JSON body parser hands it over. */
function resigned(account: ReturnType<typeof createAccount>, body: object): unknown {
  const sig = signUtf8(canonicalJson(body), account.root.privateKey);
  return JSON.parse(JSON.stringify({ ...body, proof: { type: "Ed25519", key: account.did, sig } }));
}

describe("POST /profiles: a profile a newer app published", () => {
  /** A signed v2 carrying `pronouns`, a field this build has never heard of, and a revocation. */
  function newerProfile() {
    const account = createAccount();
    const phone = createDevice();
    const laptop = createDevice();
    const devices = [
      { did: laptop.did, auth: authorizeDevice(account, laptop.did, { issued: ISSUED }) },
    ];
    const { proof: _p, ...body } = buildProfile(account, {
      version: 2,
      devices,
      revoked: [phone.did],
    });
    return { account, phone, laptop, raw: resigned(account, { ...body, pronouns: "they/them" }) };
  }

  it("accepts it, keeps the field, serves it back verifiable, and enforces its revocation", async () => {
    const svc = new ProfilesService(testBlocklist());
    const controller = controllerFor(svc);
    const { account, phone, laptop, raw } = newerProfile();

    expect(await controller.publish(raw)).toEqual({ ok: true, id: account.did, version: 2 });
    expect(svc.isRevoked(account.did, phone.did)).toBe(true); // the revocation the strict parse used to drop
    expect(svc.isRevoked(account.did, laptop.did)).toBe(false);
    const served = controller.resolve(account.did);
    expect(served).toMatchObject({ pronouns: "they/them" });
    expect(verifyProfile(JSON.parse(JSON.stringify(served)))).toBe(true);
  });

  it("keeps the field across a restart", async () => {
    const store = memoryProfiles();
    const { account, raw } = newerProfile();
    expect(await new ProfilesService(testBlocklist(), store).publish(raw)).toMatchObject({
      ok: true,
    });

    const svc2 = new ProfilesService(testBlocklist(), store);
    await svc2.onModuleInit();
    const served = svc2.get(account.did);
    expect(served).toMatchObject({ pronouns: "they/them" });
    expect(verifyProfile(JSON.parse(JSON.stringify(served)))).toBe(true);
  });

  it("still refuses a body that is not a profile, or one whose signature does not cover the field", async () => {
    const controller = controllerFor();
    for (const body of [null, "junk", { id: "did:key:z6Mk" }]) {
      const err = await rejectedWith(() => controller.publish(body));
      expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(err.getResponse()).toEqual({ ok: false, error: "invalid" });
    }
    // The field added after signing is a tamper, as it is on every read.
    const { raw } = newerProfile();
    const tampered = { ...(raw as Record<string, unknown>), mood: "sly" };
    const err = await rejectedWith(() => controller.publish(tampered));
    expect(err.getResponse()).toEqual({ ok: false, error: "invalid" });
  });
});

describe("POST /profiles: text Postgres can't store", () => {
  const svc = new ProfilesService(testBlocklist());
  const signed = (displayName: string) =>
    buildProfile(createAccount(), { version: 1, devices: [], displayName });

  it.each([
    ["a NUL", "a\u0000b"],
    ["a NUL behind a backslash", "a\\\u0000"],
    ["half a surrogate pair", "a\ud83d"],
  ])("refuses %s as invalid", async (_case, name) => {
    expect(await svc.publish(signed(name))).toEqual({ ok: false, error: "invalid" });
  });

  it.each([
    ["an emoji", "fox 🦊"],
    ["a backslash before the same letters", "a\\u0000 \\ud83d"],
    ["another control character", "a\tb"],
  ])("takes %s", async (_case, name) => {
    expect(await svc.publish(signed(name))).toMatchObject({ ok: true });
  });
});

describe("POST /profiles: the size cap", () => {
  /** A signed profile of exactly `bytes`, padded with `pad` in a field this build does not know. */
  function signedOfSize(bytes: number, pad = "x") {
    const account = createAccount();
    const phone = createDevice();
    const devices = [
      { did: phone.did, auth: authorizeDevice(account, phone.did, { issued: ISSUED }) },
    ];
    const { proof: _p, ...body } = buildProfile(account, { version: 1, devices, updated: ISSUED });
    const padBytes = Buffer.byteLength(pad, "utf8");
    const room = bytes - profileBytes(resigned(account, { ...body, notes: "" }));
    const doc = resigned(account, { ...body, notes: pad.repeat(Math.ceil(room / padBytes)) });
    return { account, doc };
  }

  it("accepts a doc of exactly the cap, and answers one byte more 413 tooLarge without storing it", async () => {
    const svc = new ProfilesService(testBlocklist());
    const controller = controllerFor(svc);
    const atCap = signedOfSize(MAX_PROFILE_BYTES);
    expect(profileBytes(atCap.doc)).toBe(MAX_PROFILE_BYTES);
    expect(await controller.publish(atCap.doc)).toMatchObject({ ok: true });

    const over = signedOfSize(MAX_PROFILE_BYTES + 1);
    const err = await rejectedWith(() => controller.publish(over.doc));
    expect(err.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
    expect(err.getResponse()).toEqual({
      ok: false,
      error: "tooLarge",
      message: `profile exceeds ${MAX_PROFILE_BYTES} bytes`,
    });
    expect(svc.get(over.account.did)).toBeUndefined();
  });

  it("counts UTF-8 bytes, so a doc under the cap in characters but over it in bytes is refused", async () => {
    const controller = controllerFor();
    const { doc } = signedOfSize(MAX_PROFILE_BYTES + 2, "é"); // two bytes, one character
    expect(JSON.stringify(doc).length).toBeLessThan(MAX_PROFILE_BYTES);
    expect(profileBytes(doc)).toBeGreaterThan(MAX_PROFILE_BYTES);
    const err = await rejectedWith(() => controller.publish(doc));
    expect(err.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
  });

  it("answers a number the canonicalizer refuses 400 invalid, as before the cap, not a 500", async () => {
    const controller = controllerFor();
    const { doc } = signedOfSize(2_000);
    const json = JSON.stringify(doc);
    // Only JSON.parse can write it: `1e400` parses to Infinity, which canonical JSON has no form for.
    for (const body of [
      '{"x":1e400}',
      json.replace(/"version":1/, '"version":1e400'),
      json.replace(/^\{/, '{"notes2":1e400,'),
    ]) {
      expect(body).toContain("1e400");
      const err = await rejectedWith(() => controller.publish(JSON.parse(body)));
      expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(err.getResponse()).toEqual({ ok: false, error: "invalid" });
    }
  });

  it("answers a small body nested too deep to measure 413 too, not a 500", async () => {
    const controller = controllerFor();
    const { doc } = signedOfSize(2_000);
    const deep: unknown = JSON.parse("[".repeat(20_000) + "]".repeat(20_000));
    const err = await rejectedWith(() =>
      controller.publish({ ...(doc as Record<string, unknown>), deep }),
    );
    expect(err.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
  });
});

describe("POST /profiles/remove (doc/spec/identity.md §6.3)", () => {
  /** `account`'s removal at `version`, made out to this server unless `host` says otherwise. */
  const removalOf = (account: ReturnType<typeof createAccount>, version: number, host = HOST) =>
    buildProfileRemoval(account, { version, host });

  /** An account whose v2 revoked its phone, published to a fresh registry over `store`. */
  async function published(store = memoryProfiles()) {
    const account = createAccount();
    const phone = createDevice();
    const laptop = createDevice();
    const devices = [
      { did: laptop.did, auth: authorizeDevice(account, laptop.did, { issued: ISSUED }) },
    ];
    const v1 = buildProfile(account, { version: 1, devices, displayName: "Alice" });
    const v2 = buildProfile(account, { version: 2, devices, revoked: [phone.did] });
    const svc = new ProfilesService(testBlocklist(), store);
    await svc.publish(v1);
    await svc.publish(v2);
    const controller = controllerFor(svc);
    return { account, phone, laptop, v1, v2, svc, controller, store };
  }

  it("drops the profile, keeps its revocations, and answers 404 like a profile never published", async () => {
    const { account, phone, laptop, controller, svc } = await published();
    const removal = removalOf(account, 3);
    expect(await controller.remove(removal)).toEqual({ ok: true, id: account.did, version: 3 });

    expect(svc.get(account.did)).toBeUndefined();
    expect([...svc.accounts()]).toEqual([]);
    expect(svc.isRevoked(account.did, phone.did)).toBe(true);
    expect(svc.isRevoked(account.did, laptop.did)).toBe(false);
    const err = await rejectedWith(() => controller.resolve(account.did));
    expect(err.getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect(err.getResponse()).toEqual({ ok: false, error: "unknownProfile" });
  });

  it("refuses a replayed old profile with the held version, and takes a newer one back", async () => {
    const { account, phone, v1, v2, controller, svc } = await published();
    await controller.remove(removalOf(account, 3));
    for (const old of [v1, v2]) {
      const err = await rejectedWith(() => controller.publish(old));
      expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
      expect(err.getResponse()).toEqual({ ok: false, error: "stale", version: 3 });
    }

    // The player publishes again without the old `revoked` list, which a client can't read back.
    const back = buildProfile(account, { version: 4, devices: [], displayName: "Back" });
    expect(await controller.publish(back)).toEqual({ ok: true, id: account.did, version: 4 });
    expect(svc.get(account.did)).toEqual(back);
    expect([...svc.accounts()]).toEqual([account.did]);
    expect(svc.isRevoked(account.did, phone.did)).toBe(true); // the kept revocation outlasts it
    // And the removal can't be replayed past the newer profile.
    const replay = await rejectedWith(() => controller.remove(removalOf(account, 3)));
    expect(replay.getResponse()).toEqual({ ok: false, error: "stale", version: 4 });
  });

  it("takes the same removal again, and refuses a lower one with the held version", async () => {
    const { account, controller } = await published();
    const removal = removalOf(account, 3);
    expect(await controller.remove(removal)).toMatchObject({ ok: true, version: 3 });
    expect(await controller.remove(removal)).toMatchObject({ ok: true, version: 3 });
    const early = await rejectedWith(() => controller.remove(removalOf(account, 2)));
    expect(early.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(early.getResponse()).toEqual({ ok: false, error: "stale", version: 3 });
  });

  it("keeps a record for an account it held nothing for, so an older copy can't arrive later", async () => {
    const { account, v2 } = await published();
    const elsewhere = new ProfilesService(testBlocklist());
    const controller = controllerFor(elsewhere);
    const removal = removalOf(account, 3);
    expect(await controller.remove(removal)).toEqual({ ok: true, id: account.did, version: 3 });
    expect(await elsewhere.publish(v2)).toEqual({ ok: false, error: "stale", version: 3 });
  });

  it("refuses another host, a bad signature, an unknown field and a body that is no removal", async () => {
    const { account, controller, svc } = await published();
    const forOther = removalOf(account, 3, "other.example");
    const tampered = { ...removalOf(account, 3), version: 9 };
    const { proof: _p, ...body } = removalOf(account, 3);
    const extra = resigned(account, { ...body, reason: "left" });
    for (const bad of [forOther, tampered, extra, null, "junk", { id: 7 }]) {
      const err = await rejectedWith(() => controller.remove(bad));
      expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(err.getResponse()).toEqual({ ok: false, error: "invalid" });
    }
    expect(svc.get(account.did)).toBeDefined(); // nothing was taken
    // The host compares without case, as DNS does.
    const upper = removalOf(account, 3, HOST.toUpperCase());
    expect(await controller.remove(upper)).toMatchObject({ ok: true });
  });

  it("answers 413 tooLarge for a removal over the cap, before any signature check", async () => {
    const { account, controller, svc } = await published();
    const padded = {
      ...removalOf(account, 3),
      pad: "x".repeat(MAX_PROFILE_REMOVAL_BYTES),
    };
    const err = await rejectedWith(() => controller.remove(padded));
    expect(err.getStatus()).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
    expect(err.getResponse()).toMatchObject({ ok: false, error: "tooLarge" });
    expect(svc.get(account.did)).toBeDefined();
  });

  it("lets a blocked account remove its profile", async () => {
    const account = createAccount();
    const store = memoryProfiles();
    await new ProfilesService(testBlocklist(), store).publish(
      buildProfile(account, { version: 1, devices: [] }),
    );
    const svc = new ProfilesService(testBlocklist([account.did]), store);
    await svc.onModuleInit();
    const controller = controllerFor(svc);
    const removal = removalOf(account, 2);
    expect(await controller.remove(removal)).toMatchObject({ ok: true, version: 2 });
    expect(svc.get(account.did)).toBeUndefined();
  });

  it("keeps the removal and its revocations across a restart", async () => {
    const { account, phone, store, controller } = await published();
    await controller.remove(removalOf(account, 3));
    const restarted = new ProfilesService(testBlocklist(), store);
    await restarted.onModuleInit();
    expect(restarted.get(account.did)).toBeUndefined();
    expect(restarted.isRevoked(account.did, phone.did)).toBe(true);
    expect(await store.count()).toBe(0);
  });
});

describe("a profile write the database refused", () => {
  /**
   * A store over `held` whose next `put`s fail, or every one for an account in `refused`, and a
   * registry over it that has read it. `before` runs ahead of each `put`.
   */
  async function broken(held = memoryProfiles(), blocked: DidKey[] = []) {
    let failures = 0;
    const refused = new Set<DidKey>();
    const hooks: { before?: () => void | Promise<void> } = {};
    const store: ProfileStore = {
      ...held,
      put: async (record) => {
        await hooks.before?.();
        if (refused.has(record.id) || failures-- > 0) throw new Error("the database is away");
        await held.put(record);
      },
    };
    const cfg = { writeLocked: false };
    const blocklist = testBlocklist(blocked);
    const svc = new ProfilesService(blocklist, store, cfg);
    await svc.onModuleInit();
    await svc.onModuleDestroy(); // the rounds run by hand here
    const restarted = async (): Promise<ProfilesService> => {
      const again = new ProfilesService(testBlocklist(), held);
      await again.onModuleInit();
      await again.onModuleDestroy();
      return again;
    };
    const fail = (times: number) => (failures = times);
    return { svc, cfg, blocklist, refused, hooks, restarted, fail };
  }

  /** An account, its lost phone, and its profile at v1 and, with the phone revoked, at v2. */
  function player() {
    const [account, phone] = [createAccount(), createDevice()];
    const devices = [{ did: phone.did, auth: authorizeDevice(account, phone.did) }];
    return {
      account,
      phone,
      v1: buildProfile(account, { version: 1, devices }),
      v2: buildProfile(account, { version: 2, devices: [], revoked: [phone.did] }),
    };
  }

  it("is made again when the player sends the same profile again", async () => {
    const { account, phone, v1, v2 } = player();
    const { svc, restarted, fail } = await broken();
    await svc.publish(v1);
    fail(2);
    await expect(svc.publish(v2)).rejects.toThrow("the database is away");
    // Enforced from the first try on, and still an error while the database is away.
    expect(svc.isRevoked(account.did, phone.did)).toBe(true);
    await expect(svc.publish(v2)).rejects.toThrow("the database is away");
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(false);

    expect(await svc.publish(v2)).toMatchObject({ ok: true });
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
    // Saved now, so the same profile is the stale one it always was.
    expect(await svc.publish(v2)).toEqual({ ok: false, error: "stale", version: 2 });
  });

  it("does not take another profile of the same version for a retry", async () => {
    const { account, v1, v2 } = player();
    const { svc, restarted, fail } = await broken();
    await svc.publish(v1);
    fail(1);
    await expect(svc.publish(v2)).rejects.toThrow();
    const other = buildProfile(account, { version: 2, devices: [], displayName: "Other" });
    expect(await svc.publish(other)).toEqual({ ok: false, error: "stale", version: 2 });
    expect((await restarted()).get(account.did)).toEqual(v1);
  });

  it("is made again when the player sends the same removal again", async () => {
    const { account, v1 } = player();
    const { svc, restarted, fail } = await broken();
    await svc.publish(v1);
    const removal = buildProfileRemoval(account, { version: 2, host: HOST });
    fail(1);
    await expect(svc.remove(removal, HOST)).rejects.toThrow("the database is away");
    expect((await restarted()).get(account.did)).toEqual(v1);

    expect(await svc.remove(removal, HOST)).toMatchObject({ ok: true, version: 2 });
    expect((await restarted()).get(account.did)).toBeUndefined();
  });

  it("is made again when a blocked account sends the same revocation again", async () => {
    const { account, phone, v1, v2 } = player();
    const held = memoryProfiles();
    await new ProfilesService(testBlocklist(), held).publish(v1);
    const { svc, restarted, fail } = await broken(held, [account.did]);
    fail(1);
    await expect(svc.publish(v2)).rejects.toThrow("the database is away");
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(false);

    expect(await svc.publish(v2)).toEqual({ ok: false, error: "denied" });
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
  });

  it("is made again after a wait, without the player, and not while the server is locked", async () => {
    const { account, phone, v1, v2 } = player();
    const { svc, cfg, restarted, fail } = await broken();
    await svc.publish(v1);
    fail(2);
    await expect(svc.publish(v2)).rejects.toThrow();
    await svc.saveAgain(); // still away: the record waits for the next round
    cfg.writeLocked = true;
    await svc.saveAgain();
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(false);

    cfg.writeLocked = false;
    await svc.saveAgain();
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
  });

  it("is made again in the same round as a record that keeps failing", async () => {
    const stuck = player();
    const { account, phone, v2 } = player();
    const { svc, refused, restarted, fail } = await broken();
    refused.add(stuck.account.did);
    await expect(svc.publish(stuck.v1)).rejects.toThrow();
    fail(1);
    await expect(svc.publish(v2)).rejects.toThrow();
    await svc.saveAgain();
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
  });

  it("stops in the middle of a round when the server is locked", async () => {
    const [first, second] = [player(), player()];
    const { svc, cfg, hooks, restarted, fail } = await broken();
    fail(2);
    await expect(svc.publish(first.v1)).rejects.toThrow();
    await expect(svc.publish(second.v1)).rejects.toThrow();
    hooks.before = () => {
      cfg.writeLocked = true;
    };
    await svc.saveAgain();
    const again = await restarted();
    expect(again.get(first.account.did)).toEqual(first.v1);
    expect(again.get(second.account.did)).toBeUndefined();
  });

  it("is made once more when the server stops, after the round that is running", async () => {
    const [first, second] = [player(), player()];
    const { svc, hooks, restarted, fail } = await broken();
    fail(1);
    await expect(svc.publish(first.v2)).rejects.toThrow();
    const gate = makeGate();
    hooks.before = () => gate.promise;
    const round = svc.saveAgain();
    await flush();
    delete hooks.before;
    fail(1);
    await expect(svc.publish(second.v2)).rejects.toThrow();
    const stopped = svc.onModuleDestroy();
    gate.resolve();
    await Promise.all([round, stopped]);
    const again = await restarted();
    for (const { account, phone } of [first, second]) {
      expect(again.isRevoked(account.did, phone.did)).toBe(true);
    }
  });

  it("is made for every account when the server stops, however many there are", async () => {
    const players = Array.from({ length: 60 }, player);
    const { svc, restarted, fail } = await broken();
    fail(players.length);
    for (const { v2 } of players) await expect(svc.publish(v2)).rejects.toThrow();
    await svc.onModuleDestroy();
    const again = await restarted();
    expect(players.every(({ account, phone }) => again.isRevoked(account.did, phone.did))).toBe(
      true,
    );
  });

  it("is made again when it fails while the server stops", async () => {
    const { account, phone, v2 } = player();
    const { svc, hooks, restarted, fail } = await broken();
    const gate = makeGate();
    hooks.before = () => gate.promise;
    fail(1);
    const published = svc.publish(v2).catch((err: unknown) => err);
    await flush();
    const stopped = svc.onModuleDestroy();
    gate.resolve();
    expect(await published).toBeInstanceOf(Error);
    await stopped;
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
  });

  it("stays denied for an account blocked since, and is saved all the same", async () => {
    const { account, phone, v1, v2 } = player();
    const { svc, blocklist, restarted, fail } = await broken();
    await svc.publish(v1);
    fail(1);
    await expect(svc.publish(v2)).rejects.toThrow();
    await blocklist.add({ did: account.did, addedBy: "admin", addedAt: ISSUED });
    expect(await svc.publish(v2)).toEqual({ ok: false, error: "denied" });
    expect((await restarted()).isRevoked(account.did, phone.did)).toBe(true);
  });
});
