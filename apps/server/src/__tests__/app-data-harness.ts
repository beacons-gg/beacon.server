import { randomBytes } from "node:crypto";
import {
  appDataRecordHash,
  buildAppDataDeletion,
  buildAppDataReaders,
  createWallet,
  sealAppData,
  type Wallet,
} from "@beaconsgg/identity";
import type { AppDataHeader, AppDataPutResult, DidKey } from "@beaconsgg/protocol-types";
import { AppDataBodies } from "../app-data/app-data-bodies";
import { AppDataBudgets } from "../app-data/app-data-budgets";
import { type AppDataConfig, AppDataService } from "../app-data/app-data.service";
import { MemoryAppDataStore } from "./memory-stores";
import { makeClock, memoryBlobStore, TEST_GAME } from "./test-helpers";

export const HOST = "test.example";
export const CLIENT = "203.0.113.7";
export const MINUTE = 60;
export const DAY = 86_400;

/** One install of the test game. The server reads nothing into the id. */
const INSTALL = "install-1";

/** What a player's device makes of some data: a signed header and its encrypted body. */
export interface Sealed {
  header: AppDataHeader;
  data?: string;
}

/** A save by `wallet` whose body is a little over `bytes` long. */
export function seal(
  wallet: Wallet,
  savedAt: string,
  over: { name?: string; game?: string; version?: number; bytes?: number } = {},
): Sealed {
  const { name = "main", game = TEST_GAME, version = 1, bytes = 64 } = over;
  const { header, body } = sealAppData(wallet, {
    name,
    game,
    version,
    savedAt,
    seen: [[INSTALL, version]],
    data: randomBytes(bytes),
  });
  return { header, data: Buffer.from(body).toString("base64") };
}

/** The record that `wallet` deleted a save. */
export function deletion(
  wallet: Wallet,
  savedAt: string,
  over: { name?: string; game?: string; version?: number } = {},
): Sealed {
  const { name = "main", game = TEST_GAME, version = 2 } = over;
  const seen: [string, number][] = [[INSTALL, version]];
  return { header: buildAppDataDeletion(wallet, { name, game, version, savedAt, seen }) };
}

/** A reader list for the test game that names no linked device. */
export const readerList = (wallet: Wallet, version: number, game = TEST_GAME) =>
  buildAppDataReaders(wallet.account, {
    game,
    version,
    readers: [],
    servers: [`https://${HOST}`],
  });

/**
 * {@link AppDataService} over the memory store and a bucket in memory, with a clock a case moves.
 * Every account has a profile unless `standings` says otherwise.
 */
export function appDataHarness(
  opts: { bucket?: boolean; config?: Partial<AppDataConfig>; storageLimit?: number } = {},
) {
  const clock = makeClock();
  const store = new MemoryAppDataStore();
  const { blob, blobs } = memoryBlobStore();
  const config: AppDataConfig = {
    enabled: true,
    host: HOST,
    maxBytes: 1024 * 1024,
    accountBytes: 4 * 1024 * 1024,
    retentionDays: 730,
    writeLocked: false,
    ...opts.config,
  };
  const standings = new Map<DidKey, "held" | "removed" | "unknown">();
  const revoked = new Set<DidKey>();
  /** What a case changes: whether a backup runs, and how much storage there is. */
  const world = { filesInUse: false, storageLimit: opts.storageLimit ?? Infinity };
  const service = new AppDataService(config, {
    store,
    bodies: new AppDataBodies(store, (opts.bucket ?? true) ? blob : null, {
      now: clock.now,
      filesInUse: () => world.filesInUse,
    }),
    budgets: new AppDataBudgets(),
    profiles: {
      standing: (account) => standings.get(account) ?? "held",
      isRevoked: (_account, device) => revoked.has(device),
    },
    storage: { room: async () => world.storageLimit - (await store.tierBytes("cold")) },
    now: clock.now,
  });
  const nowIso = (): string => new Date(clock.now()).toISOString();

  /** Put `sealed` in place of what the server holds under its name, or of `ifHash`. */
  const put = async (
    wallet: Wallet,
    { header, data }: Sealed,
    params: { ifHash?: string | null; use?: "active" | "archive"; client?: string } = {},
  ): Promise<AppDataPutResult> => {
    const account = wallet.account.did;
    const held = await store.read(account, header.game);
    const current =
      held.records.find((r) => r.name === header.name)?.recordHash ??
      (held.deletedAll && appDataRecordHash(held.deletedAll.env));
    const ifHash = params.ifHash === undefined ? (current ?? null) : params.ifHash;
    return service.put(
      account,
      header.game,
      { host: HOST, header, ifHash, ...(params.use ? { use: params.use } : {}) },
      data,
      params.client ?? CLIENT,
    );
  };

  return {
    service,
    store,
    blob,
    blobs,
    clock,
    config,
    standings,
    revoked,
    world,
    put,
    /** Seal a save now and put it. */
    save: (wallet: Wallet, over: Parameters<typeof seal>[2] = {}, params = {}) =>
      put(wallet, seal(wallet, nowIso(), over), params),
    seal: (wallet: Wallet, over: Parameters<typeof seal>[2] = {}) => seal(wallet, nowIso(), over),
    delete: (wallet: Wallet, over: Parameters<typeof deletion>[2] = {}, params = {}) =>
      put(wallet, deletion(wallet, nowIso(), over), params),
    nowIso,
  };
}

export { appDataRecordHash, createWallet, TEST_GAME };
