import {
  appDataReadersReplace,
  appDataRecordHash,
  sha256Base64url,
  verifyAppDataHeader,
  verifyAppDataReaders,
} from "@beaconsgg/identity";
import type {
  AppDataCheckResult,
  AppDataDeleteResult,
  AppDataFetchResult,
  AppDataHeld,
  AppDataLimits,
  AppDataPutParams,
  AppDataPutResult,
  AppDataReaders,
  AppDataReadersResult,
  AppDataRefusal,
  AppDataTier,
  DidKey,
  OpEnvelope,
} from "@beaconsgg/protocol-types";
import { KeyedMutex } from "@beaconsgg/server-runtime";
import {
  HttpStatus,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { badRequest, refusal, writeLocked } from "../common/capability-http";
import type { DeviceRevocations } from "../common/signed-request-gate";
import { SIGNED_REQUEST_WINDOW_MS } from "../common/signed-request";
import type { ServerConfig } from "../config";
import type { StorageRoom } from "../media/storage-limit";
import { liveView } from "../settings/live-config";
import type {
  AppDataGame,
  AppDataRecord,
  AppDataStore,
  AppDataUsage,
} from "../stores/app-data-store";
import type { AppDataBodies } from "./app-data-bodies";
import type { AppDataBudgets } from "./app-data-budgets";
import { AppDataTiers, type AppDataTiersConfig, DAY_MS } from "./app-data-tiers";

/** The most saves one account can keep for one game. */
const MAX_SAVES_PER_GAME = 4;
/** The most saves one account can keep over every game. */
export const MAX_SAVES = 64;
/** The most deletion records kept for one account. The oldest goes first. */
export const MAX_DELETION_RECORDS = 64;
/** The most games one account can keep a reader list for. */
export const MAX_READER_LISTS = 64;

/** How fresh a date stays without a write: activity is recorded at most once a day. */
const ACTIVITY_MS = DAY_MS;

/** The knobs the service needs, lifted out of {@link ServerConfig} so it's easy to test. */
export interface AppDataConfig extends AppDataTiersConfig {
  /** This server's own name, which every request has to name. */
  host: string;
  accountBytes: number;
}

/** The app data slice, as accessors over the live config: see settings/live-config.ts. */
export function appDataConfigFrom(c: ServerConfig): AppDataConfig {
  return liveView(c, {
    enabled: "appDataEnabled",
    host: "host",
    maxBytes: "appDataMaxBytes",
    accountBytes: "appDataAccountBytes",
    retentionDays: "appDataRetentionDays",
    hotLimitBytes: "appDataHotLimitBytes",
    writeLocked: "writeLocked",
  });
}

/** What the service asks of the rest of the server. */
export interface AppDataDeps {
  store: AppDataStore;
  bodies: AppDataBodies;
  budgets: AppDataBudgets;
  /** The profile registry: whether an account may write here, and which devices it revoked. */
  profiles: DeviceRevocations & { standing(account: DidKey): "held" | "removed" | "unknown" };
  /** The limit cold saves share with media. */
  storage: StorageRoom;
  now?: () => number;
}

/**
 * App data: a game's private saves for each player (beacon.core `doc/spec/app-data.md`, and
 * `doc/spec/app-data.md` here for how this server stores them). A save is encrypted on the player's
 * device. The server checks who signed a header, what it replaces and how much room there is, and
 * stores the body as bytes it can't read.
 *
 * Every refusal is thrown as its HTTP answer. The controller has already verified the envelope.
 *
 * One account's requests run one at a time, and so does a background move of one of its saves, so a
 * write decides on what it read. Different accounts run side by side: their limits hold for each,
 * and the two limits they share can be passed by what is in flight at once, as media's can.
 */
@Injectable()
export class AppDataService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("AppData");
  private readonly store: AppDataStore;
  private readonly bodies: AppDataBodies;
  private readonly budgets: AppDataBudgets;
  private readonly tiers: AppDataTiers;
  private readonly now: () => number;
  private readonly accounts = new KeyedMutex();

  constructor(
    private readonly cfg: AppDataConfig,
    private readonly deps: AppDataDeps,
  ) {
    this.store = deps.store;
    this.bodies = deps.bodies;
    this.budgets = deps.budgets;
    this.now = deps.now ?? ((): number => Date.now());
    this.tiers = new AppDataTiers(cfg, {
      store: deps.store,
      bodies: deps.bodies,
      storage: deps.storage,
      accounts: this.accounts,
      now: this.now,
    });
  }

  onModuleInit(): void {
    this.tiers.start();
  }

  onModuleDestroy(): Promise<void> {
    return this.tiers.stop();
  }

  /** Whether the feature is on (routes 404 when off). */
  get enabled(): boolean {
    return this.cfg.enabled;
  }

  /**
   * Refuse a request made out to another server. An envelope doesn't say which server it is for, so
   * without this a dishonest server could pass on a deletion it received.
   */
  assertHost(host: string): void {
    if (host.toLowerCase() !== this.cfg.host.toLowerCase()) {
      badRequest(`this request is for ${host}, and this server is ${this.cfg.host}`);
    }
  }

  /** Describe the saves of one game, or only those in `names`. Reads no body. */
  async check(
    account: DidKey,
    game: string,
    names?: readonly string[],
  ): Promise<AppDataCheckResult> {
    const held = await this.store.read(account, game);
    const records = names ? held.records.filter((r) => names.includes(r.name)) : held.records;
    await this.markActive(account, game, held, records, names ? { names } : {});
    return {
      ok: true,
      saves: records.map((r) => this.describe(r)),
      ...(held.readers ? { readers: document(held.readers.list) } : {}),
      ...(held.deletedAll ? { deletedAll: document(held.deletedAll.env) } : {}),
      limits: this.limits(),
    };
  }

  /** One save with its body. A small save that had gone cold from lying idle becomes hot again. */
  fetch(account: DidKey, game: string, name: string): Promise<AppDataFetchResult> {
    return this.accounts.run(account, async () => {
      const held = await this.store.read(account, game);
      const record = held.records.find((r) => r.name === name);
      if (!record) return { ok: true, limits: this.limits() };

      let body: Buffer | undefined;
      let movedFrom: AppDataTier | undefined;
      if (record.hash !== null) {
        body = await this.bodies.read(record);
        if (body === undefined) {
          // The device that asks still has the save, or another server does: with the row gone, the
          // next sync puts it back here.
          this.logger.warn("the bucket no longer has the body of a save, so the save was removed");
          await this.store.remove(record, this.nowIso());
          return { ok: true, limits: this.limits() };
        }
        if (await this.tiers.warmUp(record, body)) movedFrom = "cold";
      }
      await this.markActive(account, game, held, [record], { names: [name], used: true });
      return {
        ok: true,
        save: this.describe(record, movedFrom),
        ...(body ? { data: body.toString("base64") } : {}),
        limits: this.limits(),
      };
    });
  }

  /**
   * Store a save or the record that one was deleted (beacon.core `doc/spec/app-data.md` §4.1).
   * `client` is the address the request came from.
   */
  async put(
    account: DidKey,
    game: string,
    params: AppDataPutParams,
    data: string | undefined,
    client: string,
  ): Promise<AppDataPutResult> {
    const { header, ifHash } = params;
    const checked = verifyAppDataHeader(header, { account, game });
    if (!checked.ok) badRequest(`the save's header does not verify: ${checked.reason}`);
    if (this.deps.profiles.isRevoked(account, header.device)) {
      badRequest("the account revoked the device that signed this save");
    }
    if (Date.parse(header.savedAt) > this.now() + SIGNED_REQUEST_WINDOW_MS) {
      badRequest("savedAt is more than five minutes ahead of this server's clock");
    }
    const body = header.deleted === true ? noBody(data) : this.bodyOf(header, data);
    if (body !== null) this.assertProfile(account);

    return this.accounts.run(account, async () => {
      const held = await this.store.read(account, game);
      const current = held.records.find((r) => r.name === header.name);
      const recordHash = appDataRecordHash(header);
      // The same record again: a client whose reply was lost.
      if (current?.recordHash === recordHash) return this.stored(current);
      const replaces =
        current?.recordHash ?? (held.deletedAll && appDataRecordHash(held.deletedAll.env));
      if (replaces !== (ifHash ?? undefined)) throw this.stale(current, held);

      const usage = await this.store.usage(account);
      const now = this.nowIso();
      const next: AppDataRecord = {
        account,
        game,
        name: header.name,
        header,
        recordHash,
        hash: header.deleted === true ? null : header.hash,
        size: body?.length ?? 0,
        tier: "hot",
        archive: params.use === "archive",
        object: null,
        activeAt: now,
        usedAt: now,
      };
      if (body !== null) {
        this.assertRoom(usage, held, next, current);
        const tier = await this.tiers.tierFor(next, current);
        if (tier === undefined) throw quotaExceeded("server storage is full");
        next.tier = tier;
        this.assertWriteBudget(next);
        if (tier === "cold" && this.bodies.hasBucket) {
          this.assertCanStore(usage, client);
          next.object = await this.bodies.upload(body);
        }
      }
      await this.commit(usage, client, () =>
        this.store.put(next, next.object === null ? body : null, MAX_DELETION_RECORDS),
      );
      if (body !== null) this.budgets.countWrite(next, next.tier, this.now());
      if (current?.object) this.tiers.discard([current.object]);
      const hotBefore = current?.tier === "hot" ? current.size : 0;
      if (next.tier === "hot" && next.size > hotBefore) this.tiers.evictIfFull();
      const moved = current !== undefined && current.hash !== null && body !== null;
      return this.stored(next, moved && current.tier !== next.tier ? current.tier : undefined);
    });
  }

  /** Store a newer reader list for one game (beacon.core `doc/spec/app-data.md` §6.1). */
  async putReaders(
    account: DidKey,
    game: string,
    list: AppDataReaders,
    client: string,
  ): Promise<AppDataReadersResult> {
    if (!verifyAppDataReaders(list, { account, game })) {
      badRequest("the reader list is not one the account signed for this game");
    }
    this.assertProfile(account);
    return this.accounts.run(account, async () => {
      const current = (await this.store.read(account, game)).readers?.list;
      if (current && !appDataReadersReplace(list, current)) {
        // Neither replaces the other when they are the same list, and then there is nothing to do.
        if (!appDataReadersReplace(current, list)) return { ok: true, version: current.version };
        throw refuse(HttpStatus.CONFLICT, "stale", "this server holds a newer reader list", {
          readers: document(current),
        });
      }
      const usage = await this.store.usage(account);
      if (!current && usage.readerLists >= MAX_READER_LISTS) {
        throw quotaExceeded(`an account keeps reader lists for ${MAX_READER_LISTS} games here`);
      }
      await this.commit(usage, client, () =>
        this.store.putReaders(account, game, { list, activeAt: this.nowIso() }),
      );
      return { ok: true, version: list.version };
    });
  }

  /** Delete every save of the account, in every game, and keep `env` as the record of it. */
  deleteAll(account: DidKey, env: OpEnvelope, client: string): Promise<AppDataDeleteResult> {
    return this.accounts.run(account, async () => {
      const usage = await this.store.usage(account);
      const { saves, objects } = await this.commit(usage, client, () =>
        this.store.deleteAll(account, { env, activeAt: this.nowIso() }),
      );
      this.tiers.discard(objects);
      return { ok: true, deleted: saves };
    });
  }

  /** The background pass, run hourly ({@link AppDataTiers.sweep}). */
  sweep(): Promise<void> {
    return this.tiers.sweep();
  }

  /** Resolves once the work requests left behind is done, for tests. */
  idle(): Promise<void> {
    return this.tiers.idle();
  }

  /**
   * Store what a request changes. The limits count it only once it is stored, so a write that the
   * server fails to store can be sent again.
   */
  private async commit<T>(
    usage: AppDataUsage,
    client: string,
    store: () => Promise<T>,
  ): Promise<T> {
    this.assertCanStore(usage, client);
    const stored = await store();
    if (!usage.known) this.budgets.countNewAccount(client, this.now());
    return stored;
  }

  /**
   * Refuse a change that can't be stored now: from a new account when its address brought too many,
   * and from anyone once the server is locked read-only. The lock's guard let this request in before
   * that, and a save stored after the final backup would be lost with this server.
   *
   * Asked right before the store, and before an upload too, which is work done for nothing otherwise.
   */
  private assertCanStore(usage: AppDataUsage, client: string): void {
    if (this.cfg.writeLocked) writeLocked();
    if (usage.known) return;
    const now = this.now();
    const until = this.budgets.newAccountBlockedUntil(client, now);
    if (until === undefined) return;
    throw refuse(
      HttpStatus.TOO_MANY_REQUESTS,
      "rateLimited",
      "too many new accounts from this address",
      { retryAfter: secondsUntil(until, now) },
    );
  }

  /** The limits of this server as every reply carries them. */
  private limits(): AppDataLimits {
    return {
      hotBytes: this.tiers.hotBytes(),
      saveBytes: this.cfg.maxBytes,
      accountBytes: this.cfg.accountBytes,
      saves: MAX_SAVES_PER_GAME,
    };
  }

  /** What a reply says about one record. `movedFrom` is the tier this request moved it out of. */
  private describe(record: AppDataRecord, movedFrom?: AppDataTier): AppDataHeld {
    const { retentionDays } = this.cfg;
    const nextWrite = this.budgets.blockedUntil(record, record.tier, this.now());
    return {
      header: document(record.header),
      tier: record.tier,
      ...(movedFrom ? { movedFrom } : {}),
      ...(retentionDays > 0
        ? { expiresAt: iso(Date.parse(record.activeAt) + retentionDays * DAY_MS) }
        : {}),
      ...(nextWrite !== undefined ? { nextWriteAt: iso(nextWrite) } : {}),
    };
  }

  private stored(record: AppDataRecord, movedFrom?: AppDataTier): AppDataPutResult {
    return { ok: true, save: this.describe(record, movedFrom), limits: this.limits() };
  }

  /** `409 stale`, with what the server holds under the name. */
  private stale(current: AppDataRecord | undefined, { deletedAll }: AppDataGame): Error {
    const holds = current
      ? { save: this.describe(current) }
      : deletedAll
        ? { deletedAll: document(deletedAll.env) }
        : {};
    return refuse(
      HttpStatus.CONFLICT,
      "stale",
      "ifHash does not name what this server holds",
      holds,
    );
  }

  /** The bytes of a save's body, checked against its header. */
  private bodyOf(header: { hash: string; size: number }, data: string | undefined): Buffer {
    const limit = this.cfg.maxBytes;
    if (header.size > limit) {
      throw refuse(
        HttpStatus.PAYLOAD_TOO_LARGE,
        "tooLarge",
        `a save is at most ${limit} bytes here`,
        { limit },
      );
    }
    const body = Buffer.from(data ?? "", "base64");
    if (body.length !== header.size || sha256Base64url(body) !== header.hash) {
      badRequest("the body is not the one the header names");
    }
    return body;
  }

  /**
   * Only an account with a profile here may keep saves: the server learns of revoked devices from
   * it. After a removal the answer says so, since publishing again would bring back what the player
   * deleted.
   */
  private assertProfile(account: DidKey): void {
    const standing = this.deps.profiles.standing(account);
    if (standing === "held") return;
    throw refuse(
      HttpStatus.NOT_FOUND,
      "unknownProfile",
      "publish the account's profile to this server first",
      standing === "removed" ? { removed: true } : {},
    );
  }

  /**
   * The account's own limits. A write that makes its save no larger always passes, so an account
   * that a lowered setting left over the limit can still save.
   */
  private assertRoom(
    usage: AppDataUsage,
    held: AppDataGame,
    next: AppDataRecord,
    current: AppDataRecord | undefined,
  ): void {
    if (current === undefined || current.hash === null) {
      if (held.records.filter((r) => r.hash !== null).length >= MAX_SAVES_PER_GAME) {
        throw quotaExceeded(`an account keeps ${MAX_SAVES_PER_GAME} saves for one game here`);
      }
      if (usage.saves >= MAX_SAVES) {
        throw quotaExceeded(`an account keeps ${MAX_SAVES} saves here`);
      }
    }
    const grows = next.size - (current?.size ?? 0);
    if (grows > 0 && usage.bytes + grows > this.cfg.accountBytes) {
      throw quotaExceeded(`an account keeps ${this.cfg.accountBytes} bytes here`);
    }
  }

  private assertWriteBudget(next: AppDataRecord): void {
    const now = this.now();
    const until = this.budgets.blockedUntil(next, next.tier, now);
    if (until === undefined) return;
    const overHotBytes = next.size - this.tiers.hotBytes();
    throw refuse(
      HttpStatus.TOO_MANY_REQUESTS,
      "rateLimited",
      `too many writes of ${next.tier} saves`,
      {
        retryAfter: secondsUntil(until, now),
        ...(overHotBytes > 0 ? { overHotBytes } : {}),
      },
    );
  }

  /**
   * Record that the owner asked about or read `records`, which are part of what `held` read. A date
   * less than a day old stays as it is, so a game that checks often costs one write a day.
   */
  private async markActive(
    account: DidKey,
    game: string,
    held: AppDataGame,
    records: readonly AppDataRecord[],
    opts: { names?: readonly string[]; used?: boolean },
  ): Promise<void> {
    const old = new Date(this.now() - ACTIVITY_MS).toISOString();
    const dates = [
      ...records.map((r) => r.activeAt),
      ...(opts.used ? records.map((r) => r.usedAt) : []),
      ...(held.readers ? [held.readers.activeAt] : []),
      ...(held.deletedAll ? [held.deletedAll.activeAt] : []),
    ];
    if (!dates.some((date) => date <= old)) return;
    const now = this.nowIso();
    await this.store.touch(account, game, now, opts);
    for (const record of records) record.activeAt = now;
  }

  private nowIso(): string {
    return iso(this.now());
  }
}

/** A refusal with the details core's schema has a field for. */
const refuse = (
  status: HttpStatus,
  error: string,
  message: string,
  details: Partial<Omit<AppDataRefusal, "ok" | "error" | "message">> = {},
): Error => refusal(status, error, message, details);

const quotaExceeded = (message: string): Error =>
  refuse(HttpStatus.PAYLOAD_TOO_LARGE, "quotaExceeded", message);

/** A deletion has no body. */
function noBody(data: string | undefined): null {
  if (data !== undefined) badRequest("a deletion has no body");
  return null;
}

/** A signed document as a reply passes it through: with every field the writer signed. */
const document = (signed: object): Record<string, unknown> => signed as Record<string, unknown>;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Whole seconds from `now` to `until`, rounded up, so a client that waits them never comes early. */
const secondsUntil = (until: number, now: number): number => Math.ceil((until - now) / 1000);
