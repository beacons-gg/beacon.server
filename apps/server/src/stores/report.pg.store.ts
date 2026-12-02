import type {
  DidKey,
  ReportAction,
  ReportReason,
  ReportSnapshot,
  ReportState,
} from "@beaconsgg/protocol-types";
import type { Pool } from "pg";
import {
  type OpenReportCounts,
  type ReportFiling,
  type ReportListQuery,
  type ReportOutcome,
  type ReportPage,
  type ReportRefiling,
  type ReportScope,
  type ReportStore,
  type StoredReport,
  type StoredReportTarget,
  reportTargetKey,
  toReportPage,
} from "./report-store";

const COLUMNS = [
  "id",
  "reporter",
  "game",
  "target_key",
  "target_owner",
  "reason",
  "note",
  "snapshot",
  "state",
  "filed_at",
  "resolved_at",
  "resolved_by",
  "resolved_action",
  "resolved_note",
] as const;

/** Every column, and every column but the snapshot for a list that leaves it out. */
const SELECT_REPORTS = `SELECT ${COLUMNS.join(", ")} FROM reports`;
const SELECT_REPORTS_WITHOUT_SNAPSHOTS = `SELECT ${COLUMNS.filter((c) => c !== "snapshot").join(", ")} FROM reports`;

const FILE =
  "INSERT INTO reports (id, reporter, game, target_key, target_owner, reason, note, snapshot, " +
  "state, filed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9)";

/** A DB row → the {@link StoredReport} it holds. */
interface ReportDbRow {
  id: string;
  reporter: string;
  game: string | null;
  target_key: string;
  target_owner: string | null;
  reason: string;
  note: string | null;
  snapshot?: string;
  state: string;
  filed_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_action: string | null;
  resolved_note: string | null;
}

function rowToReport(r: ReportDbRow): StoredReport {
  return {
    id: r.id,
    reporter: r.reporter as DidKey,
    ...(r.game !== null ? { game: r.game } : {}),
    target: JSON.parse(r.target_key) as StoredReportTarget,
    ...(r.target_owner !== null ? { targetOwner: r.target_owner as DidKey } : {}),
    reason: r.reason as ReportReason,
    ...(r.note !== null ? { note: r.note } : {}),
    ...(r.snapshot !== undefined ? { snapshot: JSON.parse(r.snapshot) as ReportSnapshot } : {}),
    state: r.state as ReportState,
    filedAt: r.filed_at,
    ...(r.resolved_at !== null
      ? {
          resolution: {
            action: r.resolved_action as ReportAction,
            by: r.resolved_by as DidKey,
            at: r.resolved_at,
            ...(r.resolved_note !== null ? { note: r.resolved_note } : {}),
          },
        }
      : {}),
  };
}

/** Postgres {@link ReportStore}: the production twin, over `reports` (`0032_reports`). */
export class PgReportStore implements ReportStore {
  constructor(private readonly pool: Pool) {}

  async file(f: ReportFiling): Promise<void> {
    await this.pool.query(FILE, [
      f.id,
      f.reporter,
      f.game ?? null,
      reportTargetKey(f.target),
      f.targetOwner ?? null,
      f.reason,
      f.note ?? null,
      JSON.stringify(f.snapshot),
      f.filedAt,
    ]);
  }

  async refile(
    reporter: DidKey,
    target: StoredReportTarget,
    r: ReportRefiling,
  ): Promise<string | undefined> {
    const res = await this.pool.query<{ id: string }>(
      "UPDATE reports SET game = $3, reason = $4, note = $5, filed_at = $6 " +
        "WHERE reporter = $1 AND target_key = $2 AND state = 'open' RETURNING id",
      [reporter, reportTargetKey(target), r.game ?? null, r.reason, r.note ?? null, r.filedAt],
    );
    return res.rows[0]?.id;
  }

  async list(q: ReportListQuery): Promise<ReportPage> {
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${String(params.length)}`;
    };
    if (q.reporter !== undefined) where.push(`reporter = ${bind(q.reporter)}`);
    if (q.target !== undefined) where.push(`target_key = ${bind(reportTargetKey(q.target))}`);
    if (q.state === "open") where.push("state = 'open'");
    if (q.state === "resolved") where.push("state <> 'open'");
    if (q.cursor !== undefined) {
      where.push(`(filed_at, id) < (${bind(q.cursor.filedAt)}, ${bind(q.cursor.id)})`);
    }
    const res = await this.pool.query<ReportDbRow>(
      (q.withoutSnapshots ? SELECT_REPORTS_WITHOUT_SNAPSHOTS : SELECT_REPORTS) +
        (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
        ` ORDER BY filed_at DESC, id DESC LIMIT ${bind(q.limit + 1)}`,
      params,
    );
    return toReportPage(res.rows.map(rowToReport), q.limit);
  }

  async resolveOpen(scope: ReportScope, o: ReportOutcome): Promise<number> {
    // The item cascade reads the target as JSON, so it can't use an index. It scans the open
    // reports only, which the caps on open reports keep bounded.
    const res = await this.pool.query(
      "UPDATE reports SET state = $2, resolved_at = $3, resolved_by = $4, resolved_action = $5, " +
        "resolved_note = $6 WHERE state = 'open' AND ($9::text IS NULL OR filed_at <= $9) " +
        "AND (target_key = $1 " +
        "OR ($7::text IS NOT NULL AND target_key::jsonb ->> 'type' = 'item' " +
        "AND target_key::jsonb ->> 'room' = $7) " +
        "OR ($8::text IS NOT NULL AND target_owner = $8))",
      [
        reportTargetKey(scope.target),
        o.state,
        o.resolution.at,
        o.resolution.by,
        o.resolution.action,
        o.resolution.note ?? null,
        scope.itemsInRoom ?? null,
        scope.scoutsOwnedBy ?? null,
        scope.filedBefore ?? null,
      ],
    );
    return res.rowCount ?? 0;
  }

  async countOpen(upTo?: number): Promise<number> {
    // `LIMIT NULL` is no limit. With one, the count stops at the cap however many are open.
    const res = await this.pool.query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM reports WHERE state = 'open' LIMIT $1) AS open",
      [upTo ?? null],
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async countOpenOn(target: StoredReportTarget, reporter: DidKey): Promise<OpenReportCounts> {
    const res = await this.pool.query<{ on_target: string; by_reporter: string }>(
      "SELECT COUNT(*) AS on_target, COUNT(*) FILTER (WHERE reporter = $2) AS by_reporter " +
        "FROM reports WHERE target_key = $1 AND state = 'open'",
      [reportTargetKey(target), reporter],
    );
    return {
      onTarget: Number(res.rows[0]?.on_target ?? 0),
      byReporter: Number(res.rows[0]?.by_reporter ?? 0),
    };
  }

  async sweepResolved(before: string): Promise<number> {
    const res = await this.pool.query(
      "DELETE FROM reports WHERE state <> 'open' AND resolved_at < $1",
      [before],
    );
    return res.rowCount ?? 0;
  }
}
