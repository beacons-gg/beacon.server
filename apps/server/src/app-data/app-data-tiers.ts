import type { AppDataTier } from "@beaconsgg/protocol-types";
import type { KeyedMutex } from "@beaconsgg/server-runtime";
import { Logger } from "@nestjs/common";
import type { StorageRoom } from "../media/storage-limit";
import type { AppDataRecord, AppDataSaveRow, AppDataStore } from "../stores/app-data-store";
import type { AppDataBodies } from "./app-data-bodies";

/** The largest body a hot save can have: 128 KiB. */
const HOT_BYTES = 131_072;

/** A hot limit that is this full starts moving saves out. */
const EVICT_ABOVE = 0.9;
/** Moving saves out stops at this much of the hot limit. */
const EVICT_DOWN_TO = 0.8;
/** How many saves one query of a background pass returns. */
const BATCH = 50;

export const DAY_MS = 24 * 60 * 60_000;
/** A hot save nobody read or wrote for this long goes cold. */
const IDLE_MS = 30 * DAY_MS;

/** How often the background pass runs. */
const SWEEP_MS = 60 * 60_000;
/** When the first pass runs, so that a server restarted every hour still gets one. */
const FIRST_SWEEP_MS = 5 * 60_000;
/** How long shutdown waits for background work. What is left is picked up by a later pass. */
const SHUTDOWN_WAIT_MS = 5000;

/** The knobs the tiers need: a part of `AppDataConfig`, read live. */
export interface AppDataTiersConfig {
  enabled: boolean;
  maxBytes: number;
  /** 0 keeps every save. */
  retentionDays: number;
  hotLimitBytes?: number | undefined;
  /** Whether the server is locked read-only (live): background work waits until it lifts. */
  writeLocked: boolean;
}

export interface AppDataTiersDeps {
  store: AppDataStore;
  bodies: AppDataBodies;
  /** The limit cold saves share with media. */
  storage: StorageRoom;
  /** One account's work at a time: shared with the requests, so a move never races a write. */
  accounts: KeyedMutex;
  now: () => number;
}

/**
 * Which saves are hot and which are cold, and the work that keeps it that way
 * (`doc/spec/app-data.md` §3). A hot save is small and its body is in the database. A cold one is
 * large, idle or archived, and its body is in the bucket when the server has one.
 *
 * On a server with no bucket every body stays in the database and no save moves. A game sees the
 * same tiers and limits there.
 */
export class AppDataTiers {
  private readonly logger = new Logger("AppData");
  /** Work a request started and doesn't wait for. */
  private readonly background = new Set<Promise<void>>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private evicting = false;
  private sweeping = false;
  private stopped = false;

  constructor(
    private readonly cfg: AppDataTiersConfig,
    private readonly deps: AppDataTiersDeps,
  ) {}

  /** Start the hourly pass. It checks the capability itself, since that is a runtime setting. */
  start(): void {
    const pass = (): void => {
      if (this.sweeping) return;
      this.sweeping = true;
      this.inBackground("the hourly pass", () =>
        this.sweep().finally(() => {
          this.sweeping = false;
        }),
      );
    };
    this.timers = [setTimeout(pass, FIRST_SWEEP_MS), setInterval(pass, SWEEP_MS)];
    for (const timer of this.timers) timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    await Promise.race([
      this.idle(),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref()),
    ]);
    await this.deps.bodies.close();
  }

  /** Resolves once the work requests left behind is done. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.all(this.background);
  }

  /** The largest body a hot save can have here. */
  hotBytes(): number {
    return Math.min(HOT_BYTES, this.cfg.maxBytes);
  }

  /**
   * The tier a write lands in: hot when the body is small enough and the game didn't ask for
   * archive, unless the hot saves are at their limit. Then the save goes to the bucket instead.
   * Undefined when there is no room for it in storage either.
   */
  async tierFor(
    next: AppDataRecord,
    current: AppDataRecord | undefined,
  ): Promise<AppDataTier | undefined> {
    const grows = (tier: AppDataTier): number =>
      next.size - (current?.tier === tier ? current.size : 0);
    if (!next.archive && next.size <= this.hotBytes()) {
      if (await this.hotFits(grows("hot"))) return "hot";
      if (!this.deps.bodies.hasBucket) return undefined;
    }
    const more = grows("cold");
    return more <= 0 || more <= (await this.deps.storage.room()) ? "cold" : undefined;
  }

  /**
   * Make a small cold save hot again after a read. Not one the game archived, not while the hot
   * saves are so many that others would have to move out for it, and not once the server is locked.
   * `record` is updated in place.
   */
  async warmUp(record: AppDataRecord, body: Buffer): Promise<boolean> {
    if (record.tier === "hot" || record.archive || record.size > this.hotBytes()) return false;
    if (this.cfg.writeLocked) return false;
    if (!(await this.hotFits(record.size, EVICT_ABOVE))) return false;
    const place = { tier: "hot", object: null } as const;
    if (!(await this.deps.store.move(record, place, body, this.nowIso()))) return false;
    if (record.object !== null) this.discard([record.object]);
    Object.assign(record, place);
    return true;
  }

  /** Start moving the saves unused for longest to the bucket, once the hot limit is nearly full. */
  evictIfFull(): void {
    if (this.cfg.hotLimitBytes === undefined || this.evicting) return;
    this.inBackground("making room for hot saves", () => this.makeRoom());
  }

  /** Delete objects no save uses any more, without making the caller wait for the bucket. */
  discard(objects: readonly string[]): void {
    if (objects.length === 0) return;
    this.inBackground("deleting unused objects", () => this.deps.bodies.discard(objects));
  }

  /**
   * The background pass: drop what nobody touched for the retention time, move idle saves to the
   * bucket and delete the objects no save uses. The pass also makes room for hot saves, for a server
   * that is over its limit after a restore, a lower limit or a move that failed: there no write
   * fits, so none starts the work.
   */
  async sweep(): Promise<void> {
    if (this.paused()) return;
    await this.expire();
    if (!this.deps.bodies.hasBucket) return;
    // First what is cold already and only in the wrong place, since it takes no more room.
    await this.moveAll((limit) => this.deps.store.unplaced(limit));
    const idleSince = new Date(this.deps.now() - IDLE_MS).toISOString();
    await this.moveAll((limit) => this.deps.store.idle(limit, idleSince));
    await this.makeRoom();
    await this.deps.bodies.sweep(() => this.paused());
  }

  /** Background work stops between two saves when the server shuts down or is locked. */
  private paused(): boolean {
    return this.stopped || !this.cfg.enabled || this.cfg.writeLocked;
  }

  /** Whether `bytes` more of hot saves stay within `share` of the hot limit. */
  private async hotFits(bytes: number, share = 1): Promise<boolean> {
    const limit = this.cfg.hotLimitBytes;
    if (limit === undefined || bytes <= 0) return true;
    return (await this.deps.store.tierBytes("hot")) + bytes <= limit * share;
  }

  /** Move the saves unused for longest to the bucket when the hot limit is nearly full. */
  private async makeRoom(): Promise<void> {
    const limit = this.cfg.hotLimitBytes;
    if (limit === undefined || !this.deps.bodies.hasBucket || this.evicting) return;
    this.evicting = true;
    try {
      const hotBytes = await this.deps.store.tierBytes("hot");
      if (hotBytes <= limit * EVICT_ABOVE) return;
      await this.moveAll(
        (batch) => this.deps.store.idle(batch),
        (moved) => hotBytes - moved <= limit * EVICT_DOWN_TO,
      );
    } finally {
      this.evicting = false;
    }
  }

  private async expire(): Promise<void> {
    const { retentionDays } = this.cfg;
    if (retentionDays === 0) return;
    const before = new Date(this.deps.now() - retentionDays * DAY_MS).toISOString();
    let gone = 0;
    let batch = BATCH;
    while (batch === BATCH && !this.paused()) {
      batch = await this.deps.store.expire(before, BATCH, this.nowIso());
      gone += batch;
    }
    if (gone > 0) {
      this.logger.log(`removed ${gone} save(s) nobody used for ${retentionDays} days`);
    }
  }

  /**
   * Move the saves `find` returns to the bucket, a batch at a time, until a batch moves none or
   * `enough` bytes moved. A save that storage has no room for stays where it is.
   */
  private async moveAll(
    find: (limit: number) => Promise<AppDataSaveRow[]>,
    enough: (moved: number) => boolean = () => false,
  ): Promise<void> {
    let moved = 0;
    let before: number;
    do {
      before = moved;
      // Once a batch, since each look adds up every save and every photo.
      let room = await this.deps.storage.room();
      for (const record of await find(BATCH)) {
        if (this.paused() || enough(moved)) return;
        // A cold save counts toward storage already, wherever its body is.
        const more = record.tier === "hot" ? record.size : 0;
        if (more > Math.max(room, 0) || !(await this.toBucket(record))) continue;
        room -= more;
        moved += record.size;
      }
    } while (moved > before);
  }

  /**
   * Move a save's body from the database to the bucket, which makes a hot save cold. False, and the
   * save stays where it is, when it changed since it was read.
   */
  private toBucket(record: AppDataSaveRow): Promise<boolean> {
    const { store, bodies, accounts } = this.deps;
    return accounts.run(record.account, async () => {
      const body = await store.body(record);
      if (body === undefined) return false;
      const object = await bodies.upload(body);
      const moved = await store.move(record, { tier: "cold", object }, null, this.nowIso());
      if (!moved) this.discard([object]);
      return moved;
    });
  }

  /** Run work no request waits for. A failure is logged, and a later pass picks up what is left. */
  private inBackground(what: string, work: () => Promise<void>): void {
    const task: Promise<void> = work()
      .catch((err: unknown) => {
        this.logger.warn(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => this.background.delete(task));
    this.background.add(task);
  }

  private nowIso(): string {
    return new Date(this.deps.now()).toISOString();
  }
}
