/**
 * Private saves from the client SDK against two real servers: the sync that core tests over a fake
 * server and the routes this repository tests with its own envelopes, meeting on the wire. Not a
 * flow of the driver, since the skew matrix runs the driver against servers from before app data.
 */
import { randomBytes } from "node:crypto";
import {
  type AppDataBase,
  type AppDataSyncInput,
  createClient,
  type ServerEntry,
} from "@beaconsgg/client-sdk";
import {
  authorizeDevice,
  buildProfile,
  createDevice,
  createWallet,
  type Wallet,
} from "@beaconsgg/identity";
import type { ProfileDoc } from "@beaconsgg/protocol-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootServer, type BootedServer } from "./boot-server";

const GAME = "cards";
const client = createClient({ game: GAME });

interface Deck {
  cards: string[];
}

let booted: BootedServer[] = [];
let servers: ServerEntry[] = [];
beforeAll(async () => {
  const env = { BEACON_APPDATA: "on" };
  booted = await Promise.all([
    bootServer("beacon_flows_saves_a", env),
    bootServer("beacon_flows_saves_b", env),
  ]);
  servers = await Promise.all(booted.map((s) => client.addServer(s.origin)));
});
afterAll(() => Promise.all(booted.map((s) => s.stop())));

let player: Wallet;
let profile: ProfileDoc;
beforeEach(() => {
  player = createWallet();
  const origins = servers.map((s) => s.origin);
  const appData = { game: GAME, servers: origins };
  profile = buildProfile(player.account, { version: 1, devices: [], displayName: "e2e", appData });
});

/** One of the player's phones, which keeps what a sync returned as a game does. */
function phone() {
  const device = createDevice();
  const wallet = { ...player, device, auth: authorizeDevice(player.account, device.did) };
  const kept = new Map<string, string>();
  const store = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  const held: { data: Deck | null; base: AppDataBase | null } = { data: null, base: null };
  const sync = async (over: Partial<AppDataSyncInput<Deck>> = {}) => {
    const result = await client.syncAppData<Deck>({
      servers,
      wallet,
      name: "main",
      local: held.data,
      base: held.base,
      store,
      profile,
      merge: ({ local, remote }) => ({
        cards: [...new Set([...local.cards, ...remote.cards])].sort(),
      }),
      ...over,
    });
    held.data = result.data;
    held.base = result.base;
    return result;
  };
  return { wallet, held, sync };
}

describe("private saves over the wire", () => {
  it("advertises the capability, under a name the client signs requests for", () => {
    for (const { verified, descriptor } of servers) {
      expect(verified).toBe(true);
      expect(descriptor?.capabilities).toContain("appdata");
    }
  });

  it("merges what two phones wrote, publishing the profile to servers that had none", async () => {
    const [one, two] = [phone(), phone()];
    expect(await one.sync()).toMatchObject({ status: "empty", data: null });
    one.held.data = { cards: ["ace"] };
    const written = await one.sync();
    expect(written).toMatchObject({
      status: "synced",
      servers: [{ tier: "hot" }, { tier: "hot" }],
    });
    expect(await two.sync()).toMatchObject({
      status: "synced",
      data: { cards: ["ace"] },
      listed: servers.map((s) => s.origin),
    });

    one.held.data = { cards: ["ace", "king"] };
    two.held.data = { cards: ["ace", "two"] };
    await one.sync();
    const merged = { status: "synced", data: { cards: ["ace", "king", "two"] } };
    expect(await two.sync()).toMatchObject(merged);
    expect(await one.sync()).toMatchObject(merged);
  });

  it("keeps a large save cold, and says when it can be written again", async () => {
    const [one, two] = [phone(), phone()];
    const album = (): Deck => ({ cards: [randomBytes(200_000).toString("base64")] });
    for (let i = 0; i < 3; i += 1) {
      one.held.data = album();
      const cold = { ok: true, tier: "cold" };
      expect(await one.sync()).toMatchObject({ status: "synced", servers: [cold, cold] });
    }
    const last = one.held.data;
    expect(await two.sync()).toMatchObject({ status: "synced", data: last });

    one.held.data = album();
    const { status, servers: reports } = await one.sync();
    expect(status).toBe("unsaved");
    for (const report of reports) {
      expect(report).toMatchObject({ ok: false, error: "rateLimited" });
      expect(report.retryAfterSec).toBeGreaterThan(1700);
    }
  });

  it("deletes everything, and the player's other phones learn of it", async () => {
    const [one, two] = [phone(), phone()];
    one.held.data = { cards: ["ace"] };
    await one.sync();
    await two.sync();
    const deleted = await client.deleteAllAppData({ servers, wallet: one.wallet });
    expect(deleted.servers).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await two.sync()).toMatchObject({ status: "deleted", data: null });
  });
});
