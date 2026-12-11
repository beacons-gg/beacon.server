import { findItem } from "@beaconsgg/policy-engine";
import {
  canonicalJson,
  formatGlobalId,
  parseGlobalId,
  reportSnapshotFits,
  type AdminReport,
  type AdminReportsFetchParams,
  type AdminReportsFetchResult,
  type AdminReportsResolveParams,
  type DidKey,
  type GlobalId,
  type MyReport,
  type ProfileDoc,
  type ReportSnapshot,
  type ReportTarget,
  type ReportsFileParams,
  type ReportsMineParams,
  type ReportsMineResult,
  type Room,
  type ScoutReport,
} from "@beaconsgg/protocol-types";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ulid } from "ulid";
import { KeyedMutex } from "@beaconsgg/server-runtime";
import { badRequest, conflict, rateLimited } from "../common/capability-http";
import { cursorParam, encodeCursor } from "../common/keyset-cursor";
import { isThisServer } from "../common/this-server";
import type { ServerConfig } from "../config";
import { liveView } from "../settings/live-config";
import type { MediaRecord } from "../stores/media-store";
import {
  type ReportCursor,
  type ReportStore,
  type StoredReport,
  type StoredReportTarget,
  reportTargetKey,
} from "../stores/report-store";

/** Rows per page when a read leaves out `limit`. */
export const REPORTS_DEFAULT_LIMIT = 50;

/**
 * The most open reports one target may draw. Past it a new report on the target is refused
 * `409 full`, while a refiling of an open report still lands. A hundred players reporting one room
 * is a case an admin reads whole, and more add nothing to it.
 */
export const MAX_OPEN_REPORTS_PER_TARGET = 100;

/**
 * The most open reports the server holds. Past it a new report is refused `409 full` until an admin
 * resolves some. Any account that isn't blocked may report, members or not, so this bounds what a
 * crowd of throwaway accounts can make the server store.
 */
export const MAX_OPEN_REPORTS = 10_000;

/**
 * The one key every filing and resolve queues on, so the caps and "one open report" can't be raced
 * and an open report a filing counted stays open until its write lands.
 */
const FILINGS = "reports";

/** How often the retention sweep runs. Retention is counted in days, so an hour is ample. */
const SWEEP_MS = 60 * 60_000;

/** The report knobs the service needs, lifted out of {@link ServerConfig} so it's easy to test. */
export interface ReportsConfig {
  /** This server's host, the one a room target must name. */
  host: string;
  /** How long a resolved report is kept (`BEACON_REPORT_RETENTION`). */
  retentionSeconds: number;
  /** Whether the server is locked read-only (live): the sweep waits until it lifts. */
  writeLocked: boolean;
}

/** The reports slice, as accessors over the live config (see settings/live-config.ts). */
export function reportsConfigFrom(c: ServerConfig): ReportsConfig {
  return liveView(c, {
    host: "host",
    retentionSeconds: "reportRetentionSeconds",
    writeLocked: "writeLocked",
  });
}

/**
 * Where the service finds a target as the server holds it now, to check it exists and to take its
 * snapshot. Narrow on purpose, so the service needs no rooms, media or scouts module to be tested.
 */
export interface ReportTargets {
  room(id: GlobalId): Promise<Room | undefined>;
  media(hash: string): Promise<Pick<MediaRecord, "type" | "size"> | undefined>;
  scout(unique: string, nowMs: number): ScoutReport | undefined;
  profile(did: DidKey): ProfileDoc | undefined;
}

/** The report lists' keyset cursor as one opaque token (`common/keyset-cursor.ts`). */
function reportCursor(c: ReportCursor): string {
  return encodeCursor([c.filedAt, c.id]);
}

/** A route's `cursor` param back to the keyset; `400 invalid` for one this server didn't issue. */
function reportCursorParam(token: string | undefined): ReportCursor | undefined {
  const values = cursorParam(token, ["string", "string"]);
  return values && { filedAt: values[0], id: values[1] };
}

/** The room facts a report keeps: its type, place, game, name, placer and policy. */
function roomSnapshot(room: Room): ReportSnapshot {
  return {
    type: room.type,
    location: room.location,
    ...(room.game !== undefined ? { game: room.game } : {}),
    ...(room.name !== undefined ? { name: room.name } : {}),
    placedBy: room.placedBy,
    policy: room.policy,
  };
}

/** The UTF-8 bytes of a value's canonical JSON, as `reportSnapshotFits` measures a snapshot. */
function canonicalBytes(value: unknown): number {
  try {
    return utf8.encode(canonicalJson(value)).length;
  } catch {
    // No canonical form: such a field can never fit, so it goes first.
    return Number.POSITIVE_INFINITY;
  }
}
const utf8 = new TextEncoder();

/**
 * Make a snapshot fit `MAX_REPORT_SNAPSHOT_BYTES` (`reportSnapshotFits`). One that fits is kept
 * whole. Otherwise its largest top-level fields, measured as the fit measures them, are left out
 * one at a time until the rest fits, and `_omitted` names them. A room keeps its type and place
 * this way when its policy is too large. No snapshot field starts with `_` (each is a room fact or
 * a field of a strict item or scout schema), so `_omitted` can't hide one. When nothing fits the
 * snapshot is empty. A report is never refused for its snapshot: the player's report matters more
 * than the evidence.
 */
export function fitSnapshot(snapshot: ReportSnapshot): ReportSnapshot {
  if (reportSnapshotFits(snapshot)) return snapshot;
  const largestFirst = Object.entries(snapshot)
    .map(([key, value]) => [key, canonicalBytes(value)] as const)
    .sort((a, b) => b[1] - a[1]);
  const kept: ReportSnapshot = { ...snapshot };
  const omitted: string[] = [];
  for (const [key] of largestFirst) {
    delete kept[key];
    omitted.push(key);
    const trimmed = { ...kept, _omitted: omitted };
    if (reportSnapshotFits(trimmed)) return trimmed;
  }
  return {};
}

/** The target as the server holds it now: its snapshot, and its owner for a scout. */
interface TakenTarget {
  snapshot: ReportSnapshot;
  owner?: DidKey;
}

/**
 * Player reports (`doc/spec/admin-api.md` §8): a signed player files a report about a player, room,
 * item, media file or scout, reads their own reports, and an operator reads and resolves them.
 *
 * **Targets are keyed host-free.** A room is matched on its `unique` part, which never changes, and
 * a room on another host is refused `400 invalid`. Reads answer a room as `unique@<this host>`.
 *
 * **One open report per reporter and target.** Filing again keeps the report's id and snapshot,
 * replaces its reason, note and game, and moves `filedAt`. A filing after the report was resolved
 * is a new report. The store's unique index holds the rule too.
 *
 * **Bounded.** Any account that isn't blocked may report at every access level, so open reports are
 * capped per target and in total, and each account has a report budget of its own.
 *
 * **Retention.** A resolved report is deleted `BEACON_REPORT_RETENTION` after it was resolved, by a
 * sweep that waits while the server is locked read-only. An open report is never deleted.
 */
@Injectable()
export class ReportsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("Reports");
  private sweepHandle: ReturnType<typeof setInterval> | undefined;
  private readonly filings = new KeyedMutex();

  constructor(
    private readonly store: ReportStore,
    private readonly targets: ReportTargets,
    private readonly cfg: ReportsConfig,
  ) {}

  onModuleInit(): void {
    // A failed sweep (pool exhausted, connection drop) is logged and retried on the next tick, so
    // it never surfaces as an unhandled rejection.
    this.sweepHandle = setInterval(() => {
      this.sweep(Date.now()).catch((err: unknown) => {
        this.logger.warn(
          `report sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, SWEEP_MS);
    this.sweepHandle.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
  }

  /**
   * File a report from `reporter` under `game` at `now` (ms), and answer its id.
   *
   * Every refusal comes before `charge`, which bills the account's report budget, so a refused
   * filing spends nothing: a room on another host, a target the server doesn't hold (`400 invalid`,
   * a player excepted) and a full queue (`409 full`). A `charge` that answers false is refused
   * `429 rateLimited`.
   *
   * A refiling of the reporter's open report on the target never looks the target up: the report
   * keeps its snapshot and takes the new reason, note, game and `filedAt`, so a player can still
   * add to a report about a room that is gone. A new report looks the target up outside the filing
   * queue, then takes the queue again to count and write. Filings and resolves run one at a time
   * in that queue, so the caps hold exactly and an open report counted there is still open when
   * the write lands.
   */
  async file(
    reporter: DidKey,
    game: string | undefined,
    params: ReportsFileParams,
    now: number,
    charge: () => boolean,
  ): Promise<string> {
    const target = this.normalize(params.target);
    const refiling = {
      ...(game !== undefined ? { game } : {}),
      reason: params.reason,
      ...(params.note !== undefined ? { note: params.note } : {}),
      filedAt: new Date(now).toISOString(),
    };
    const bill = (): void => {
      if (!charge()) rateLimited("too many reports for this account");
    };
    /** Refile the reporter's open report, which the queue's count found. */
    const refile = async (): Promise<string> => {
      bill();
      const id = await this.store.refile(reporter, target, refiling);
      if (id === undefined) throw new Error("an open report closed while the filing queue held it");
      return id;
    };
    const refiled = await this.filings.run(FILINGS, async () =>
      (await this.store.countOpenOn(target, reporter)).byReporter > 0 ? refile() : undefined,
    );
    if (refiled !== undefined) return refiled;

    const taken = await this.take(target, now);
    return await this.filings.run(FILINGS, async () => {
      const open = await this.store.countOpenOn(target, reporter);
      // The reporter's other filing on the target landed while this one looked the target up.
      if (open.byReporter > 0) return refile();
      if (open.onTarget >= MAX_OPEN_REPORTS_PER_TARGET) {
        conflict(
          `${String(MAX_OPEN_REPORTS_PER_TARGET)} reports on this target already wait for an admin`,
          "full",
        );
      }
      if ((await this.store.countOpen(MAX_OPEN_REPORTS)) >= MAX_OPEN_REPORTS) {
        conflict(`${String(MAX_OPEN_REPORTS)} reports already wait for an admin`, "full");
      }
      bill();
      const id = ulid(now);
      await this.store.file({
        id,
        reporter,
        target,
        ...(taken.owner !== undefined ? { targetOwner: taken.owner } : {}),
        snapshot: fitSnapshot(taken.snapshot),
        ...refiling,
      });
      return id;
    });
  }

  /** One page of `reporter`'s own reports, the latest filed first, without the admin's side. */
  async mine(reporter: DidKey, params: ReportsMineParams): Promise<ReportsMineResult> {
    const cursor = reportCursorParam(params.cursor);
    const page = await this.store.list({
      reporter,
      withoutSnapshots: true,
      limit: params.limit ?? REPORTS_DEFAULT_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    return {
      ok: true,
      reports: page.reports.map((r) => this.toMine(r)),
      ...(page.nextCursor ? { nextCursor: reportCursor(page.nextCursor) } : {}),
    };
  }

  /** One page of every report, filtered by state and target, the latest filed first. */
  async fetch(params: AdminReportsFetchParams): Promise<AdminReportsFetchResult> {
    const cursor = reportCursorParam(params.cursor);
    const page = await this.store.list({
      limit: params.limit ?? REPORTS_DEFAULT_LIMIT,
      ...(params.state !== undefined ? { state: params.state } : {}),
      ...(params.target !== undefined ? { target: this.normalize(params.target) } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return {
      ok: true,
      reports: page.reports.map((r) => this.toAdmin(r)),
      ...(page.nextCursor ? { nextCursor: reportCursor(page.nextCursor) } : {}),
    };
  }

  /**
   * Close every open report on the target as `admin` at `now` (ISO), and answer how many. Two
   * cascades close more with the same outcome and action:
   *
   * - resolving a room also closes the open reports on the items in that room;
   * - resolving a player with `playerBlocked` also closes the open reports on the scouts the
   *   player owns, as their filings recorded it.
   *
   * With `filedBefore`, only the reports filed at or before it close, cascades included. A report
   * filed or refiled after the admin read the queue stays open for the admin to read.
   */
  resolve(params: AdminReportsResolveParams, admin: DidKey, now: string): Promise<number> {
    const target = this.normalize(params.target);
    const action = params.action ?? "none";
    // In the filing queue, so a filing never sees an open report close under it.
    return this.filings.run(FILINGS, () =>
      this.store.resolveOpen(
        {
          target,
          ...(target.type === "room" ? { itemsInRoom: target.room } : {}),
          ...(target.type === "player" && action === "playerBlocked"
            ? { scoutsOwnedBy: target.did }
            : {}),
          // Normalized, since `filedAt` is stored as `toISOString` writes it and compared as text.
          ...(params.filedBefore !== undefined
            ? { filedBefore: new Date(params.filedBefore).toISOString() }
            : {}),
        },
        {
          state: params.outcome,
          resolution: {
            action,
            by: admin,
            at: now,
            ...(params.note !== undefined ? { note: params.note } : {}),
          },
        },
      ),
    );
  }

  /** How many reports are open, for `admin.status`. */
  openCount(): Promise<number> {
    return this.store.countOpen();
  }

  /** The key a target is matched on, as an audit line names it: a room by its `unique`. */
  targetKey(target: ReportTarget): string {
    return reportTargetKey(this.normalize(target));
  }

  /** Delete the reports resolved more than the retention period before `now` (ms). */
  async sweep(now: number): Promise<number> {
    if (this.cfg.writeLocked) return 0;
    const before = new Date(now - this.cfg.retentionSeconds * 1000).toISOString();
    return this.store.sweepResolved(before);
  }

  /** The target as the store keys it: a room by its `unique`, refused when on another host. */
  private normalize(target: ReportTarget): StoredReportTarget {
    if (target.type !== "room" && target.type !== "item") return { ...target };
    const { unique, host } = parseGlobalId(target.room);
    if (!isThisServer(host, this.cfg)) {
      badRequest(`the room ${target.room} is not on this server`);
    }
    return target.type === "room"
      ? { type: "room", room: unique }
      : { type: "item", room: unique, unique: target.unique };
  }

  /** The target as a reader gets it: a room as `unique@<this host>`. */
  private wireTarget(target: StoredReportTarget): ReportTarget {
    if (target.type !== "room" && target.type !== "item") return target;
    const room = formatGlobalId({ unique: target.room, host: this.cfg.host });
    return target.type === "room"
      ? { type: "room", room }
      : { type: "item", room, unique: target.unique };
  }

  /** The target as the server holds it at `now` (ms), refused `400 invalid` when it holds none. */
  private async take(target: StoredReportTarget, now: number): Promise<TakenTarget> {
    switch (target.type) {
      case "player": {
        const name = this.targets.profile(target.did)?.displayName;
        return { snapshot: name !== undefined ? { displayName: name } : {} };
      }
      case "room":
        return { snapshot: roomSnapshot(await this.room(target.room)) };
      case "item": {
        const room = await this.room(target.room);
        const item =
          findItem(room, target.unique, { granted: true }) ??
          badRequest("the room holds no such item");
        return { snapshot: { ...item } };
      }
      case "media": {
        const media =
          (await this.targets.media(target.hash)) ?? badRequest("this server holds no such media");
        return { snapshot: { type: media.type, size: media.size } };
      }
      case "scout": {
        const scout =
          this.targets.scout(target.unique, now) ?? badRequest("this server relays no such scout");
        return { snapshot: { ...scout }, owner: scout.owner };
      }
    }
  }

  private async room(unique: string): Promise<Room> {
    const room = await this.targets.room(formatGlobalId({ unique, host: this.cfg.host }));
    return room ?? badRequest("this server holds no such room");
  }

  private toMine(r: StoredReport): MyReport {
    return {
      id: r.id,
      target: this.wireTarget(r.target),
      reason: r.reason,
      ...(r.note !== undefined ? { note: r.note } : {}),
      state: r.state,
      filedAt: r.filedAt,
      ...(r.resolution !== undefined ? { resolvedAt: r.resolution.at } : {}),
    };
  }

  private toAdmin(r: StoredReport): AdminReport {
    return {
      id: r.id,
      target: this.wireTarget(r.target),
      reason: r.reason,
      ...(r.note !== undefined ? { note: r.note } : {}),
      state: r.state,
      filedAt: r.filedAt,
      reporter: r.reporter,
      ...(r.game !== undefined ? { game: r.game } : {}),
      snapshot: r.snapshot ?? {},
      ...(r.resolution !== undefined ? { resolution: r.resolution } : {}),
    };
  }
}
