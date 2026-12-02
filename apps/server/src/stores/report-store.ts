import {
  canonicalJson,
  type DidKey,
  type ReportReason,
  type ReportResolution,
  type ReportSnapshot,
  type ReportState,
  type ReportTarget,
} from "@beaconsgg/protocol-types";

/**
 * A report target as the store keys it: a {@link ReportTarget} with a room named by its `unique`
 * part alone, never `unique@host`. The service parses the wire's room id, refuses a host that isn't
 * its own and adds its host back on the way out, so a target stays the same target if the host
 * changes.
 */
export type StoredReportTarget =
  | Exclude<ReportTarget, { type: "room" } | { type: "item" }>
  | { type: "room"; room: string }
  | { type: "item"; room: string; unique: string };

/** The key the store matches a target on: the canonical JSON of the {@link StoredReportTarget}. */
export function reportTargetKey(target: StoredReportTarget): string {
  return canonicalJson(target);
}

/** One new report, as the service hands it to {@link ReportStore.file}. */
export interface ReportFiling {
  /** The new report's ULID. */
  id: string;
  reporter: DidKey;
  /** The slug the filing's envelope named, absent when it named none. */
  game?: string;
  target: StoredReportTarget;
  /** The account that owns the target, kept for a scout so blocking its owner closes the report. */
  targetOwner?: DidKey;
  reason: ReportReason;
  note?: string;
  snapshot: ReportSnapshot;
  /** ISO-8601 UTC. */
  filedAt: string;
}

/**
 * A report as the store keeps it: the latest filing, its state, and how an admin resolved it. The
 * `snapshot` is absent only from a list that asked to leave it out.
 */
export interface StoredReport extends Omit<ReportFiling, "snapshot"> {
  snapshot?: ReportSnapshot;
  state: ReportState;
  /** Present exactly when `state` isn't `open`. */
  resolution?: ReportResolution;
}

/** The keyset of the report lists: the last row of a page, by `filedAt` and then `id`. */
export interface ReportCursor {
  filedAt: string;
  id: string;
}

/** Which reports {@link ReportStore.list} returns, the latest filed first. */
export interface ReportListQuery {
  /** Only this account's reports. */
  reporter?: DidKey;
  /** Only the reports on this target. */
  target?: StoredReportTarget;
  /** `open`, or `resolved` for `actioned` and `dismissed` together. Absent lists both. */
  state?: "open" | "resolved";
  limit: number;
  /** Only the rows after this one in the list's order. */
  cursor?: ReportCursor;
  /** Leave the snapshots out, for a reader that never shows them. */
  withoutSnapshots?: boolean;
}

/** One page of reports, and the cursor of the next page when another follows. */
export interface ReportPage {
  reports: StoredReport[];
  nextCursor?: ReportCursor;
}

/** What a later filing changes on an open report ({@link ReportStore.refile}). */
export type ReportRefiling = Pick<ReportFiling, "game" | "reason" | "note" | "filedAt">;

/**
 * The open reports {@link ReportStore.resolveOpen} closes: those on `target`, and with the
 * cascades a resolve asks for.
 */
export interface ReportScope {
  target: StoredReportTarget;
  /** Also the open reports on an item in the room with this `unique`. */
  itemsInRoom?: string;
  /** Also the open reports on a scout this account owns (`targetOwner`). */
  scoutsOwnedBy?: DidKey;
  /** Only the reports filed at or before this time (ISO-8601 UTC, as `filedAt` is stored). */
  filedBefore?: string;
}

/** The open reports on one target, as {@link ReportStore.countOpenOn} counts them. */
export interface OpenReportCounts {
  /** The open reports on the target. */
  onTarget: number;
  /** The reporter's open report there: 1 or 0. */
  byReporter: number;
}

/** How {@link ReportStore.resolveOpen} closes a target's open reports. */
export interface ReportOutcome {
  state: Exclude<ReportState, "open">;
  resolution: ReportResolution;
}

/**
 * Cut a page from the rows a list read, which asks for one more than `limit`: the rows past the
 * limit mean another page follows, and the last kept row is its cursor. Both stores page through
 * here, so they agree on where a page ends.
 */
export function toReportPage(rows: StoredReport[], limit: number): ReportPage {
  if (rows.length <= limit) return { reports: rows };
  const reports = rows.slice(0, limit);
  const last = reports[reports.length - 1]!;
  return { reports, nextCursor: { filedAt: last.filedAt, id: last.id } };
}

/**
 * Durable persistence for player reports (`doc/spec/admin-api.md` §8), over the `reports` table
 * (`0032_reports`). Unlike news and the member list there is no cache in front of it: reports grow
 * with use and every read is a page.
 *
 * {@link PgReportStore} implements it, and the service suites run on an in-memory fake
 * (`__tests__/memory-stores.ts`) held to the same parity suite.
 */
export interface ReportStore {
  /**
   * Store a new open report. The unique index refuses a second open report by the reporter on the
   * same target, which the service never files: it refiles that report instead.
   */
  file(filing: ReportFiling): Promise<void>;
  /**
   * Take a later filing on the reporter's open report on `target`, keeping its snapshot. Answers
   * the report's id, or `undefined` when the reporter has no open report there.
   */
  refile(
    reporter: DidKey,
    target: StoredReportTarget,
    refiling: ReportRefiling,
  ): Promise<string | undefined>;
  /** One page of reports, the latest filed first (by `filedAt`, then `id`, both descending). */
  list(query: ReportListQuery): Promise<ReportPage>;
  /** Close every open report in `scope` with `outcome`; answers how many were closed. */
  resolveOpen(scope: ReportScope, outcome: ReportOutcome): Promise<number>;
  /**
   * How many reports are open, counting no further than `upTo` when given: a cap check needs to
   * know only whether the count reached the cap, so it never counts past it.
   */
  countOpen(upTo?: number): Promise<number>;
  /** The open reports on `target`, and whether `reporter` has one of them. */
  countOpenOn(target: StoredReportTarget, reporter: DidKey): Promise<OpenReportCounts>;
  /** Delete the resolved reports resolved before `before` (ISO-8601 UTC); answers how many. */
  sweepResolved(before: string): Promise<number>;
}
