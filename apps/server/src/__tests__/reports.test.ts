import { createWallet } from "@beaconsgg/identity";
import { InMemoryStore } from "@beaconsgg/policy-engine/testing";
import { ScoutRelay } from "@beaconsgg/server-runtime";
import {
  adminReportsFetchResultSchema,
  canonicalJson,
  MAX_REPORT_SNAPSHOT_BYTES,
  REPORTS_MARKER,
  reportsMineResultSchema,
  type DidKey,
  type ProfileDoc,
  type ReportsFileParams,
  type Room,
  type ScoutReportParams,
  type ServerAccessLevel,
} from "@beaconsgg/protocol-types";
import { HttpStatus, Logger } from "@nestjs/common";
import { ulid } from "ulid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminGate } from "../common/admin-gate";
import { DidBudgets } from "../common/did-budgets";
import { NonceService } from "../common/nonce.service";
import { ReportsAdminController } from "../reports/reports-admin.controller";
import { ReportsController } from "../reports/reports.controller";
import {
  fitSnapshot,
  MAX_OPEN_REPORTS,
  MAX_OPEN_REPORTS_PER_TARGET,
  ReportsService,
  type ReportsConfig,
} from "../reports/reports.service";
import type { MediaRecord } from "../stores/media-store";
import { memoryMedia, memoryNonces, MemoryReportStore } from "./memory-stores";
import { testConfig } from "./test-config";
import {
  budgetsWith,
  makeJarRoom,
  rejectedWith,
  signedEnv,
  testBlocklist,
  testMemberList,
  testSignedRequestGate,
  TEST_ADMIN,
  TEST_GAME,
  type TestWallet,
} from "./test-helpers";

/**
 * Player reports end to end (`doc/spec/admin-api.md` §8): a player files and reads their own, and
 * an admin reads the queue and resolves a target's reports. The service runs over the memory
 * store, real rooms in the engine's in-memory store, a media store, a scout map and profiles.
 */

const HOST = "test.example";
const DAY = 24 * 60 * 60;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const MALLORY = createWallet().account.did as DidKey;
const ADMIN = TEST_ADMIN as DidKey;

const GEM = { unique: "gem", birth: { kind: "gem" }, owner: null };
const POOLED = { unique: "prize", birth: { kind: "prize" }, owner: null };

/** A jar holding a gem, with a grant pool holding a prize. */
function jar(unique = "jar1"): Room {
  const room = makeJarRoom(`${unique}@${HOST}`, 1, 47.6, -122.3, [GEM]);
  return {
    ...room,
    game: TEST_GAME,
    name: "Rude Jar",
    policy: { ops: {}, grant: { op: "take", from: "prizes", count: 1 } },
    state: { ...room.state, prizes: [POOLED] },
  } as Room;
}

const MEDIA: MediaRecord = {
  hash: "sTsF3UH10yp3koJxkELMuU3RW8jaliAhs6C2efWnAAE",
  type: "image/webp",
  size: 1234,
  owner: MALLORY,
  uploadedAt: "2026-11-30T00:00:00.000Z",
  lastAccessAt: null,
  reviewedAt: null,
  reviewedBy: null,
};

/** A relay holding one scout of Mallory's, reported at T0 for half an hour. */
function scoutRelay(): ScoutRelay {
  const relay = new ScoutRelay({ broadcast: () => undefined });
  relay.report(
    MALLORY,
    {
      unique: "scout1",
      config: { scoutType: "Sky", label: "Sky", maxSpeedId: 2, maxMoveDistanceMi: 400 },
      mintedBy: { id: MALLORY, sig: "stub" },
      name: "Spy",
      movement: {
        lastKnownLocation: { lat: 47.6, lng: -122.3 },
        locationTimestamp: new Date(T0).toISOString(),
        speedKmh: 0,
      },
      expiresAt: new Date(T0 + 30 * 60_000).toISOString(),
    } as ScoutReportParams,
    { reportedAt: new Date(T0).toISOString(), issuedAt: new Date(T0).toISOString() },
    TEST_GAME,
  );
  return relay;
}

async function harness(
  opts: { level?: ServerAccessLevel; blocked?: string[]; budgets?: DidBudgets } = {},
) {
  const admin = createWallet();
  const rooms = new InMemoryStore();
  await rooms.commit([{ kind: "putRoom", room: jar() }]);
  const media = memoryMedia();
  await media.put(MEDIA);
  const profiles = new Map<string, ProfileDoc>([
    [MALLORY, { id: MALLORY, displayName: "Mallory" } as ProfileDoc],
  ]);
  const store = new MemoryReportStore();
  const scouts = scoutRelay();
  const cfg: ReportsConfig = { host: HOST, retentionSeconds: 180 * DAY, writeLocked: false };
  const service = new ReportsService(
    store,
    {
      room: (id) => rooms.getRoom(id),
      media: (hash) => media.get(hash),
      scout: (unique, nowMs) => scouts.get(unique, nowMs),
      profile: (did) => profiles.get(did),
    },
    cfg,
  );
  const members = testMemberList({ accessLevel: opts.level ?? "open" }, [admin.account.did]);
  const gate = testSignedRequestGate({ members, blocklist: testBlocklist(opts.blocked ?? []) });
  const nonce = new NonceService(memoryNonces(), { retentionMs: 10 * 60_000, writeLocked: false });
  const player = new ReportsController(service, gate, nonce, opts.budgets ?? new DidBudgets());
  const operator = new ReportsAdminController(
    new AdminGate(gate, nonce, [admin.account.did]),
    service,
    nonce,
  );
  return { admin, rooms, scouts, store, cfg, service, player, operator, nonce };
}

/** `service.file` with a budget that always allows, for the cases that aren't about the budget. */
const filing =
  (service: ReportsService) =>
  (...args: [DidKey, string | undefined, ReportsFileParams, number]): Promise<string> =>
    service.file(...args, () => true);

const as = (w: TestWallet, op: string, params: Record<string, unknown> = {}, nonce = ulid()) =>
  signedEnv(w, op, params, nonce);
const asAdmin = (w: TestWallet, op: string, params: Record<string, unknown> = {}) =>
  signedEnv(w, op, params, undefined, null);

const ROOM = { type: "room", room: `jar1@${HOST}` } as const;

describe("fitSnapshot", () => {
  it("keeps a snapshot that fits whole", () => {
    const snapshot = { type: "jar", policy: { ops: {} } };
    expect(fitSnapshot(snapshot)).toBe(snapshot);
  });

  it("leaves out the largest fields until the rest fits, and names them", () => {
    const big = "x".repeat(MAX_REPORT_SNAPSHOT_BYTES);
    const fitted = fitSnapshot({ type: "jar", policy: { blob: big }, name: "y".repeat(40_000) });
    expect(fitted).toEqual({ type: "jar", name: "y".repeat(40_000), _omitted: ["policy"] });
    const both = fitSnapshot({ type: "jar", a: "y".repeat(40_000), b: "z".repeat(40_000) });
    expect(both).toEqual({ type: "jar", b: "z".repeat(40_000), _omitted: ["a"] });
  });

  it("ranks fields by their UTF-8 bytes, and keeps a field named omitted", () => {
    // `a` is the shorter string and the larger in UTF-8, so it goes first.
    const a = "é".repeat(20_000);
    const b = "x".repeat(30_000);
    expect(fitSnapshot({ a, b, omitted: "kept" })).toEqual({ b, omitted: "kept", _omitted: ["a"] });
  });

  it("answers an empty snapshot when not even the names of the left-out fields fit", () => {
    // The one field's name alone is over the limit, so naming it in `_omitted` can't fit either.
    expect(fitSnapshot({ ["k".repeat(MAX_REPORT_SNAPSHOT_BYTES)]: 1 })).toEqual({});
  });
});

describe("ReportsService.file", () => {
  it("keys a room on its unique part and refuses a room on another host", async () => {
    const { service, store } = await harness();
    const id = await filing(service)(MALLORY, "kites", { target: ROOM, reason: "spam" }, T0);
    const { reports } = await store.list({ limit: 10 });
    expect(reports).toMatchObject([{ id, target: { type: "room", room: "jar1" }, game: "kites" }]);

    const err = await rejectedWith(() =>
      filing(service)(
        MALLORY,
        undefined,
        { target: { type: "room", room: "jar1@elsewhere.example" }, reason: "spam" },
        T0,
      ),
    );
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(err.getResponse()).toMatchObject({ error: "invalid" });
  });

  it("matches a host whatever its case", async () => {
    const { service } = await harness();
    const target = { type: "room", room: `jar1@${HOST.toUpperCase()}` } as const;
    await expect(
      filing(service)(MALLORY, undefined, { target, reason: "spam" }, T0),
    ).resolves.toMatch(/^[0-9A-Z]{26}$/);
  });

  it("refuses every target the server doesn't hold, except a player", async () => {
    const { service, rooms } = await harness();
    const refused = [
      { type: "room", room: `gone@${HOST}` },
      { type: "item", room: `jar1@${HOST}`, unique: "nothing" },
      { type: "item", room: `gone@${HOST}`, unique: "gem" },
      { type: "media", hash: "AAAAUH10yp3koJxkELMuU3RW8jaliAhs6C2efWnAAE" },
      { type: "scout", unique: "nobody" },
    ] as const;
    for (const target of refused) {
      const err = await rejectedWith(() =>
        filing(service)(MALLORY, undefined, { target, reason: "other" }, T0),
      );
      expect(err.getStatus(), target.type).toBe(HttpStatus.BAD_REQUEST);
    }
    // A scout is gone once its report expires.
    const scout = { type: "scout", unique: "scout1" } as const;
    await expect(
      filing(service)(MALLORY, undefined, { target: scout, reason: "other" }, T0 + 3_600_000),
    ).rejects.toThrow();
    // A player needs no profile here.
    const stranger = { type: "player", did: createWallet().account.did } as const;
    await expect(
      filing(service)(MALLORY, undefined, { target: stranger, reason: "harassment" }, T0),
    ).resolves.toBeDefined();
    // A room the server removed can't be reported.
    await rooms.commit([{ kind: "deleteRoom", id: `jar1@${HOST}` }]);
    await expect(
      filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0),
    ).rejects.toThrow();
  });

  it("snapshots each target type as the server holds it", async () => {
    const { service, store, scouts } = await harness();
    const targets = [
      ROOM,
      { type: "item", room: `jar1@${HOST}`, unique: "gem" },
      { type: "item", room: `jar1@${HOST}`, unique: "prize" },
      { type: "player", did: MALLORY },
      { type: "player", did: createWallet().account.did },
      { type: "media", hash: MEDIA.hash },
      { type: "scout", unique: "scout1" },
    ] as const;
    for (const target of targets) {
      await filing(service)(MALLORY, undefined, { target, reason: "other" }, T0);
    }
    const { reports } = await store.list({ limit: 10 });
    const byKey = new Map(reports.map((r) => [canonicalJson(r.target), r.snapshot]));
    const room = jar();
    expect(byKey.get(canonicalJson({ type: "room", room: "jar1" }))).toEqual({
      type: "jar",
      location: room.location,
      game: TEST_GAME,
      name: "Rude Jar",
      placedBy: room.placedBy,
      policy: room.policy,
    });
    expect(byKey.get(canonicalJson({ type: "item", room: "jar1", unique: "gem" }))).toEqual(GEM);
    expect(byKey.get(canonicalJson({ type: "item", room: "jar1", unique: "prize" }))).toEqual(
      POOLED,
    );
    expect(byKey.get(canonicalJson({ type: "player", did: MALLORY }))).toEqual({
      displayName: "Mallory",
    });
    expect(byKey.get(canonicalJson(targets[4]))).toEqual({});
    expect(byKey.get(canonicalJson({ type: "media", hash: MEDIA.hash }))).toEqual({
      type: "image/webp",
      size: 1234,
    });
    expect(byKey.get(canonicalJson({ type: "scout", unique: "scout1" }))).toEqual(
      scouts.get("scout1", T0),
    );
  });

  it("leaves out a room's policy when the snapshot would be too large", async () => {
    const { service, store, rooms } = await harness();
    const room = jar("big");
    await rooms.commit([
      {
        kind: "putRoom",
        room: { ...room, policy: { ...room.policy, note: "x".repeat(MAX_REPORT_SNAPSHOT_BYTES) } },
      } as never,
    ]);
    await filing(service)(
      MALLORY,
      undefined,
      { target: { type: "room", room: room.id }, reason: "spam" },
      T0,
    );
    const [report] = (await store.list({ limit: 1 })).reports;
    expect(report!.snapshot).toMatchObject({ type: "jar", _omitted: ["policy"] });
    expect(report!.snapshot).not.toHaveProperty("policy");
  });

  it("files anew on a target whose report was resolved", async () => {
    const { service } = await harness();
    const first = await filing(service)(MALLORY, "kites", { target: ROOM, reason: "spam" }, T0);
    await service.resolve(
      { target: ROOM, outcome: "dismissed" },
      ADMIN,
      "2026-12-02T00:00:00.000Z",
    );
    const fresh = await filing(service)(MALLORY, "kites", { target: ROOM, reason: "spam" }, T0 + 1);
    expect(fresh).not.toBe(first);
    expect(await service.openCount()).toBe(1);
  });
});

describe("ReportsService.file: refiling, the budget and the caps", () => {
  it("refiles without the target and keeps the first snapshot", async () => {
    const { service, store, rooms } = await harness();
    const first = await filing(service)(MALLORY, "kites", { target: ROOM, reason: "spam" }, T0);
    const [before] = (await store.list({ limit: 1 })).reports;
    await rooms.commit([{ kind: "deleteRoom", id: `jar1@${HOST}` }]);
    const again = await filing(service)(
      MALLORY,
      undefined,
      { target: ROOM, reason: "hate", note: "still there" },
      T0 + 60_000,
    );
    expect(again).toBe(first);
    const [after] = (await store.list({ limit: 1 })).reports;
    expect(after!.snapshot).toEqual(before!.snapshot);
    expect(after).toMatchObject({ reason: "hate", note: "still there" });
    expect(after).not.toHaveProperty("game");
  });

  it("refiles without looking the target up", async () => {
    const { service, rooms } = await harness();
    await filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0);
    const lookup = vi.spyOn(rooms, "getRoom").mockRejectedValue(new Error("database went away"));
    await expect(
      filing(service)(MALLORY, undefined, { target: ROOM, reason: "hate" }, T0 + 1),
    ).resolves.toMatch(/^[0-9A-Z]{26}$/);
    expect(lookup).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("refiles a filing that raced the reporter's other filing on the target", async () => {
    const { service, store } = await harness();
    let charges = 0;
    const charge = (): boolean => ++charges > 0;
    const [a, b] = await Promise.all([
      service.file(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0, charge),
      service.file(MALLORY, undefined, { target: ROOM, reason: "hate" }, T0 + 1, charge),
    ]);
    expect(a).toBe(b);
    expect(charges).toBe(2);
    expect(await store.countOpen()).toBe(1);
  });

  it("waits for a filing in the queue before it resolves", async () => {
    const { service, store } = await harness();
    await filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0);
    // The refile is held mid-write while the resolve is asked for, and lands first.
    const refile = store.refile.bind(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(store, "refile").mockImplementationOnce(async (...args) => {
      await held;
      return refile(...args);
    });
    const refiling = filing(service)(MALLORY, undefined, { target: ROOM, reason: "hate" }, T0 + 1);
    await new Promise((resolve) => setImmediate(resolve));
    const resolving = service.resolve(
      { target: ROOM, outcome: "dismissed" },
      ADMIN,
      "2026-12-02T00:00:00.000Z",
    );
    release();
    await refiling;
    expect(await resolving).toBe(1);
    const [report] = (await service.fetch({})).reports;
    expect(report).toMatchObject({ reason: "hate", state: "dismissed" });
    vi.restoreAllMocks();
  });

  it("charges the budget only for a filing that passed every refusal", async () => {
    const { service, store } = await harness();
    let charges = 0;
    const charge = (): boolean => ++charges > 0;
    const refused = [
      { type: "room", room: "jar1@elsewhere.example" },
      { type: "room", room: `gone@${HOST}` },
      { type: "scout", unique: "nobody" },
    ] as const;
    for (const target of refused) {
      await expect(
        service.file(MALLORY, undefined, { target, reason: "spam" }, T0, charge),
      ).rejects.toThrow();
    }
    expect(charges).toBe(0);
    await service.file(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0, charge);
    await service.file(MALLORY, undefined, { target: ROOM, reason: "hate" }, T0, charge);
    expect(charges).toBe(2);

    const err = await rejectedWith(() =>
      service.file(
        createWallet().account.did,
        undefined,
        { target: ROOM, reason: "spam" },
        T0,
        () => false,
      ),
    );
    expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(await store.countOpen()).toBe(1);
  });

  it("refuses a new report past the per-target and the total caps, charging nothing", async () => {
    const { service, store } = await harness();
    const reporters = Array.from(
      { length: MAX_OPEN_REPORTS_PER_TARGET },
      () => createWallet().account.did,
    );
    for (const did of reporters) {
      await filing(service)(did, undefined, { target: ROOM, reason: "spam" }, T0);
    }
    let charges = 0;
    const charge = (): boolean => ++charges > 0;
    const full = await rejectedWith(() =>
      service.file(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0, charge),
    );
    expect(full.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(full.getResponse()).toMatchObject({ error: "full" });
    expect(charges).toBe(0);
    // A refiling still lands, and another target still takes reports.
    await service.file(reporters[0]!, undefined, { target: ROOM, reason: "hate" }, T0, charge);
    const player = { type: "player", did: MALLORY } as const;
    await service.file(MALLORY, undefined, { target: player, reason: "spam" }, T0, charge);
    expect(charges).toBe(2);

    vi.spyOn(store, "countOpen").mockResolvedValue(MAX_OPEN_REPORTS);
    const total = await rejectedWith(() =>
      service.file(
        createWallet().account.did,
        undefined,
        { target: player, reason: "spam" },
        T0,
        charge,
      ),
    );
    expect(total.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(charges).toBe(2);
    vi.restoreAllMocks();
  });
});

describe("ReportsService.resolve and the retention sweep", () => {
  it("closes every open report on the target and answers the count", async () => {
    const { service } = await harness();
    const ana = createWallet().account.did;
    await filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0);
    await filing(service)(ana, undefined, { target: ROOM, reason: "hate" }, T0);
    await filing(service)(
      ana,
      undefined,
      { target: { type: "player", did: MALLORY }, reason: "hate" },
      T0,
    );

    const now = "2026-12-02T00:00:00.000Z";
    const params = {
      target: ROOM,
      outcome: "actioned",
      action: "roomRemoved",
      note: "gone",
    } as const;
    expect(await service.resolve(params, ADMIN, now)).toBe(2);
    expect(await service.resolve(params, ADMIN, now)).toBe(0);
    expect(await service.openCount()).toBe(1);

    const { reports } = await service.fetch({ state: "resolved" });
    expect(reports.map((r) => r.resolution)).toEqual([
      { action: "roomRemoved", by: ADMIN, at: now, note: "gone" },
      { action: "roomRemoved", by: ADMIN, at: now, note: "gone" },
    ]);
  });

  it("resolving a room closes the reports on its items, and counts them", async () => {
    const { service, rooms } = await harness();
    await rooms.commit([{ kind: "putRoom", room: jar("jar2") }]);
    const gem = (room: string) =>
      ({ type: "item", room: `${room}@${HOST}`, unique: "gem" }) as const;
    await filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0);
    await filing(service)(MALLORY, undefined, { target: gem("jar1"), reason: "spam" }, T0);
    await filing(service)(MALLORY, undefined, { target: gem("jar2"), reason: "spam" }, T0);
    const params = { target: ROOM, outcome: "actioned", action: "roomRemoved" } as const;
    expect(await service.resolve(params, ADMIN, "2026-12-02T00:00:00.000Z")).toBe(2);
    const open = await service.fetch({ state: "open" });
    expect(open.reports.map((r) => r.target)).toEqual([gem("jar2")]);
    const closed = await service.fetch({ state: "resolved" });
    expect(closed.reports.map((r) => [r.state, r.resolution?.action])).toEqual([
      ["actioned", "roomRemoved"],
      ["actioned", "roomRemoved"],
    ]);
  });

  it("blocking a player closes the reports on the player's scouts, and dismissing doesn't", async () => {
    const { service } = await harness();
    const scout = { type: "scout", unique: "scout1" } as const;
    const player = { type: "player", did: MALLORY } as const;
    const ana = createWallet().account.did;
    await filing(service)(ana, undefined, { target: player, reason: "harassment" }, T0);
    await filing(service)(ana, undefined, { target: scout, reason: "harassment" }, T0);
    const now = "2026-12-02T00:00:00.000Z";
    const dismiss = { target: player, outcome: "dismissed" } as const;
    expect(await service.resolve(dismiss, ADMIN, now)).toBe(1);
    expect(await service.openCount()).toBe(1);

    await filing(service)(ana, undefined, { target: player, reason: "harassment" }, T0 + 1);
    const block = { target: player, outcome: "actioned", action: "playerBlocked" } as const;
    expect(await service.resolve(block, ADMIN, now)).toBe(2);
    expect(await service.openCount()).toBe(0);
  });

  it("leaves a report refiled after filedBefore open, and doesn't count it", async () => {
    const { service } = await harness();
    const ana = createWallet().account.did;
    const scout = { type: "scout", unique: "scout1" } as const;
    const player = { type: "player", did: MALLORY } as const;
    await filing(service)(MALLORY, undefined, { target: player, reason: "spam" }, T0);
    await filing(service)(ana, undefined, { target: player, reason: "spam" }, T0);
    await filing(service)(ana, undefined, { target: scout, reason: "spam" }, T0 + 1_000);
    // The admin read the queue at T0. Ana then refiles, which moves her report past the read.
    const seen = new Date(T0).toISOString();
    await filing(service)(ana, undefined, { target: player, reason: "hate" }, T0 + 2_000);
    const block = {
      target: player,
      outcome: "actioned",
      action: "playerBlocked",
      // Another offset of the same time: the server compares instants.
      filedBefore: "2026-12-01T01:00:00.000+01:00",
    } as const;
    expect(seen).toBe(new Date(block.filedBefore).toISOString());
    expect(await service.resolve(block, ADMIN, "2026-12-02T00:00:00.000Z")).toBe(1);
    const open = await service.fetch({ state: "open" });
    expect(open.reports.map((r) => [r.target.type, r.reason])).toEqual([
      ["player", "hate"],
      ["scout", "spam"],
    ]);
  });

  it("a dismissal without an action records none", async () => {
    const { service } = await harness();
    await filing(service)(MALLORY, undefined, { target: ROOM, reason: "spam" }, T0);
    await service.resolve(
      { target: ROOM, outcome: "dismissed" },
      ADMIN,
      "2026-12-02T00:00:00.000Z",
    );
    const [report] = (await service.fetch({})).reports;
    expect(report).toMatchObject({ state: "dismissed", resolution: { action: "none" } });
  });

  it("deletes resolved reports past retention, keeps open ones, and waits while locked", async () => {
    const { service, cfg } = await harness();
    const ana = createWallet().account.did;
    await filing(service)(ana, undefined, { target: ROOM, reason: "spam" }, T0);
    await service.resolve(
      { target: ROOM, outcome: "dismissed" },
      ADMIN,
      new Date(T0).toISOString(),
    );
    await filing(service)(
      MALLORY,
      undefined,
      { target: { type: "player", did: ana }, reason: "spam" },
      T0,
    );

    const later = T0 + 181 * DAY * 1000;
    cfg.writeLocked = true;
    expect(await service.sweep(later)).toBe(0);
    cfg.writeLocked = false;
    expect(await service.sweep(T0 + 179 * DAY * 1000)).toBe(0);
    expect(await service.sweep(later)).toBe(1);
    const { reports } = await service.fetch({});
    expect(reports.map((r) => r.state)).toEqual(["open"]);
  });

  it("sweeps on an interval once started, and stops with the module", async () => {
    vi.useFakeTimers();
    try {
      const { service } = await harness();
      const sweep = vi.spyOn(service, "sweep").mockRejectedValueOnce(new Error("pool gone"));
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pool gone"));
      service.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});

describe("POST /reports and /reports/mine", () => {
  it("files a signed report, and the player reads it back without the admin's side", async () => {
    const { player, operator, admin } = await harness();
    const ana = createWallet();
    const { id } = await player.file(
      as(ana, "reports.file", { target: ROOM, reason: "spam", note: "rude" }),
    );
    await operator.resolve(
      asAdmin(admin, "admin.reports.resolve", {
        target: ROOM,
        outcome: "actioned",
        action: "roomRemoved",
        note: "private",
      }),
    );
    const mine = await player.mine(as(ana, "reports.mine"));
    expect(reportsMineResultSchema.parse(mine)).toEqual(mine);
    expect(mine.reports).toEqual([
      {
        id,
        target: ROOM,
        reason: "spam",
        note: "rude",
        state: "actioned",
        filedAt: expect.any(String) as string,
        resolvedAt: expect.any(String) as string,
      },
    ]);
    expect(JSON.stringify(mine)).not.toContain("private");
  });

  it("answers a room as unique@<this host> even when filed with the host in another case", async () => {
    const { player } = await harness();
    const ana = createWallet();
    const target = { type: "item", room: `jar1@${HOST.toUpperCase()}`, unique: "gem" };
    await player.file(as(ana, "reports.file", { target, reason: "cheating" }));
    const { reports } = await player.mine(as(ana, "reports.mine"));
    expect(reports[0]!.target).toEqual({ type: "item", room: `jar1@${HOST}`, unique: "gem" });
  });

  it("pages the player's own reports, the latest first, and refuses a bad cursor", async () => {
    const { player } = await harness();
    const ana = createWallet();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const target = { type: "player", did: createWallet().account.did };
      ids.push((await player.file(as(ana, "reports.file", { target, reason: "spam" }))).id);
      void n;
    }
    await player.file(as(createWallet(), "reports.file", { target: ROOM, reason: "spam" }));
    const first = await player.mine(as(ana, "reports.mine", { limit: 2 }));
    expect(first.reports).toHaveLength(2);
    const second = await player.mine(
      as(ana, "reports.mine", { limit: 2, cursor: first.nextCursor }),
    );
    expect(second.nextCursor).toBeUndefined();
    expect([...first.reports, ...second.reports].map((r) => r.id).sort()).toEqual(ids.sort());

    for (const cursor of ["not-base64-json", Buffer.from("[1]").toString("base64url")]) {
      const err = await rejectedWith(() => player.mine(as(ana, "reports.mine", { cursor })));
      expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    }
  });

  it("answers a retried envelope with the same report, billed once", async () => {
    const budgets = budgetsWith({ BEACON_REPORT_RATE_LIMIT_MAX: "1" });
    const { player } = await harness({ budgets });
    const ana = createWallet();
    const env = as(ana, "reports.file", { target: ROOM, reason: "spam" });
    const first = await player.file(env);
    expect(await player.file(env)).toEqual(first);
  });

  it("refuses past the report budget, which is its own", async () => {
    const budgets = budgetsWith({ BEACON_REPORT_RATE_LIMIT_MAX: "2" });
    const { player } = await harness({ budgets });
    const ana = createWallet();
    for (let i = 0; i < 2; i++) {
      await player.file(as(ana, "reports.file", { target: ROOM, reason: "spam" }));
    }
    const err = await rejectedWith(() =>
      player.file(as(ana, "reports.file", { target: ROOM, reason: "spam" })),
    );
    expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(err.getResponse()).toMatchObject({ error: "rateLimited" });
    // The game write budget is untouched.
    expect(budgets.allowPlayerWrite(ana.account.did, "add")).toBe(true);
  });

  it("refuses a blocked account and a bad signature", async () => {
    const blocked = createWallet();
    const { player } = await harness({ blocked: [blocked.account.did] });
    const err = await rejectedWith(() =>
      player.file(as(blocked, "reports.file", { target: ROOM, reason: "spam" })),
    );
    expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(err.getResponse()).toMatchObject({ error: "denied" });

    const ana = createWallet();
    const env = as(ana, "reports.file", { target: ROOM, reason: "spam" });
    const tampered = { ...env, params: { target: ROOM, reason: "hate" } };
    expect((await rejectedWith(() => player.file(tampered))).getStatus()).toBe(
      HttpStatus.UNAUTHORIZED,
    );
    const wrongOp = as(ana, "reports.mine", { target: ROOM, reason: "spam" });
    expect((await rejectedWith(() => player.file(wrongOp))).getStatus()).toBe(
      HttpStatus.BAD_REQUEST,
    );
  });

  it("lets a non-member of a private server report, and read their reports", async () => {
    const { player } = await harness({ level: "private" });
    const ana = createWallet();
    await expect(
      player.file(as(ana, "reports.file", { target: ROOM, reason: "harassment" })),
    ).resolves.toMatchObject({ ok: true });
    expect((await player.mine(as(ana, "reports.mine"))).reports).toHaveLength(1);
  });

  it("records the envelope's game, and takes a report naming none", async () => {
    const { player, operator, admin } = await harness();
    const ana = createWallet();
    await player.file(as(ana, "reports.file", { target: ROOM, reason: "spam" }));
    await player.file(
      signedEnv(
        ana,
        "reports.file",
        { target: { type: "player", did: MALLORY }, reason: "spam" },
        undefined,
        null,
      ),
    );
    const { reports } = await operator.fetch(asAdmin(admin, "admin.reports.fetch"));
    expect(reports.map((r) => r.game)).toEqual([undefined, TEST_GAME]);
  });

  it("refuses bad params and a replayed read", async () => {
    const { player } = await harness();
    const ana = createWallet();
    const bad = await rejectedWith(() =>
      player.file(as(ana, "reports.file", { target: ROOM, reason: "boredom" })),
    );
    expect(bad.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    const read = as(ana, "reports.mine");
    await player.mine(read);
    expect((await rejectedWith(() => player.mine(read))).getStatus()).toBe(HttpStatus.CONFLICT);
  });
});

describe("admin.reports.*", () => {
  afterEach(() => vi.restoreAllMocks());

  function audit() {
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, "log").mockImplementation((msg: unknown) => {
      lines.push(String(msg));
    });
    return lines;
  }

  it("reads the queue with snapshots, filtered by state and target, wire-valid", async () => {
    const { player, operator, admin } = await harness();
    const ana = createWallet();
    const ben = createWallet();
    await player.file(as(ana, "reports.file", { target: ROOM, reason: "spam" }));
    await player.file(as(ben, "reports.file", { target: ROOM, reason: "hate" }));
    await player.file(
      as(ana, "reports.file", { target: { type: "player", did: MALLORY }, reason: "hate" }),
    );

    const all = await operator.fetch(asAdmin(admin, "admin.reports.fetch"));
    expect(adminReportsFetchResultSchema.parse(all)).toEqual(all);
    expect(all.reports).toHaveLength(3);
    expect(all.reports.find((r) => r.target.type === "room")).toMatchObject({
      reporter: expect.any(String) as string,
      snapshot: { type: "jar", name: "Rude Jar" },
    });

    const room = await operator.fetch(asAdmin(admin, "admin.reports.fetch", { target: ROOM }));
    expect(room.reports.map((r) => r.reporter).sort()).toEqual(
      [ana.account.did, ben.account.did].sort(),
    );
    const page = await operator.fetch(asAdmin(admin, "admin.reports.fetch", { limit: 2 }));
    expect(page.reports).toHaveLength(2);
    const rest = await operator.fetch(
      asAdmin(admin, "admin.reports.fetch", { limit: 2, cursor: page.nextCursor }),
    );
    expect(rest.reports).toHaveLength(1);
    expect(rest.nextCursor).toBeUndefined();
    const resolved = await operator.fetch(
      asAdmin(admin, "admin.reports.fetch", { state: "resolved" }),
    );
    expect(resolved.reports).toEqual([]);
    const foreign = await rejectedWith(() =>
      operator.fetch(
        asAdmin(admin, "admin.reports.fetch", {
          target: { type: "room", room: "jar1@other.example" },
        }),
      ),
    );
    expect(foreign.getStatus()).toBe(HttpStatus.BAD_REQUEST);
  });

  it("resolves a target's open reports once per nonce, with one audit line", async () => {
    const { player, operator, admin } = await harness();
    await player.file(as(createWallet(), "reports.file", { target: ROOM, reason: "spam" }));
    await player.file(as(createWallet(), "reports.file", { target: ROOM, reason: "spam" }));
    const lines = audit();
    const env = asAdmin(admin, "admin.reports.resolve", {
      target: ROOM,
      outcome: "actioned",
      action: "roomRemoved",
      note: "removed the room",
    });
    expect(await operator.resolve(env)).toEqual({ ok: true, resolved: 2 });
    expect(await operator.resolve(env)).toEqual({ ok: true, resolved: 2 });
    expect(lines).toEqual([
      `admin.reports.resolve actor=${admin.account.did} target=${canonicalJson({ type: "room", room: "jar1" })} ` +
        `outcome=actioned action=roomRemoved resolved=2 reason="removed the room"`,
    ]);
    const again = asAdmin(admin, "admin.reports.resolve", { target: ROOM, outcome: "dismissed" });
    expect(await operator.resolve(again)).toEqual({ ok: true, resolved: 0 });
  });

  it("refuses an action that doesn't fit the target, and a signer who isn't an admin", async () => {
    const { operator, admin } = await harness();
    const wrong = await rejectedWith(() =>
      operator.resolve(
        asAdmin(admin, "admin.reports.resolve", {
          target: ROOM,
          outcome: "actioned",
          action: "playerBlocked",
        }),
      ),
    );
    expect(wrong.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    const stranger = await rejectedWith(() =>
      operator.fetch(asAdmin(createWallet(), "admin.reports.fetch")),
    );
    expect(stranger.getStatus()).toBe(HttpStatus.FORBIDDEN);
    const resolve = await rejectedWith(() =>
      operator.resolve(
        asAdmin(createWallet(), "admin.reports.resolve", { target: ROOM, outcome: "dismissed" }),
      ),
    );
    expect(resolve.getStatus()).toBe(HttpStatus.FORBIDDEN);
  });
});

describe("the reports capability marker", () => {
  it("is advertised whatever the operator enabled", () => {
    expect(testConfig({}).capabilities).toContain(REPORTS_MARKER);
  });
});
