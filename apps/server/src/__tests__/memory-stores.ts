/**
 * The in-memory fakes the server's service suites run on, one import for all of them.
 *
 * No server runs on these: without `BEACON_DATABASE_URL` it refuses to start. They exist so a suite
 * about a service does not need a database, and each is held to its store's parity suite (through
 * {@link memoryTwin} in `./pg-twin`), so a fake that drifts from the Postgres store fails there
 * rather than hiding a bug in the suites that trust it.
 *
 * Two things every fake here does so that holds. Text sorts and keyset comparisons go through
 * `./byte-order`, the order the Postgres columns sort by since `0023_byte_order` (not `<`, and not
 * `localeCompare`, which is ICU). And a fake copies on the way in and on the way out, as a database
 * does, so a service that mutates what it read cannot reach the stored row through the fake either.
 */

import type {
  AccessEntry,
  BackupRun,
  BlockEntry,
  DidKey,
  AppDataTier,
  GeocodeResult,
  MailboxMessage,
} from "@beaconsgg/protocol-types";
import type { AccessStore } from "../stores/access-store";
import type {
  AppDataGame,
  AppDataKey,
  AppDataPlace,
  AppDataRecord,
  AppDataSaveRow,
  AppDataStore,
  AppDataTotals,
  AppDataUsage,
  StoredDeleteAll,
  StoredReaders,
} from "../stores/app-data-store";
import type { BackupRunPatch, BackupRunStore } from "../stores/backup-run-store";
import type { BlocklistStore } from "../stores/blocklist-store";
import type { GeocodeCacheStore } from "../stores/geocode-cache-store";
import type { MailboxStore, StoredMessage } from "../stores/mailbox-store";
import {
  MEDIA_SORTS,
  type MediaCursor,
  type MediaRecord,
  type MediaStore,
  toMediaListPage,
} from "../stores/media-store";
import type { NewsStore, StoredNewsPost } from "../stores/news-store";
import type { NonceKey, NonceStore } from "../stores/nonce-store";
import type { ProfileRecord, ProfileStore } from "../stores/profile-store";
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
} from "../stores/report-store";
import {
  decodeValue,
  encodeValue,
  type SettingRow,
  type SettingsStore,
} from "../stores/settings-store";
import { byteCompare as cmp } from "../common/byte-order";

export { MemoryPlaceStore } from "./memory-place-store";

const byAge = (a: BlockEntry, b: BlockEntry): number =>
  cmp(a.addedAt, b.addedAt) || cmp(a.did, b.did);

/** In-memory {@link AccessStore}, by DID in byte order as the interface says. */
export class MemoryAccessStore implements AccessStore {
  private readonly byDid = new Map<string, AccessEntry>();

  put(entries: readonly AccessEntry[]): Promise<void> {
    for (const entry of entries) this.byDid.set(entry.did, { ...entry });
    return Promise.resolve();
  }
  remove(did: string): Promise<boolean> {
    return Promise.resolve(this.byDid.delete(did));
  }
  all(): Promise<AccessEntry[]> {
    return Promise.resolve(
      [...this.byDid.values()].sort((a, b) => cmp(a.did, b.did)).map((e) => ({ ...e })),
    );
  }
}

/** A copy of a post, its `games` list copied too, as a database row read back would be. */
const copyPost = (p: StoredNewsPost): StoredNewsPost => ({
  ...p,
  ...(p.games !== undefined ? { games: [...p.games] } : {}),
});

/** In-memory {@link NewsStore}, by id in byte order as the interface says. */
export class MemoryNewsStore implements NewsStore {
  private readonly byId = new Map<string, StoredNewsPost>();

  put(post: StoredNewsPost): Promise<void> {
    this.byId.set(post.id, copyPost(post));
    return Promise.resolve();
  }
  remove(id: string): Promise<boolean> {
    return Promise.resolve(this.byId.delete(id));
  }
  all(): Promise<StoredNewsPost[]> {
    return Promise.resolve([...this.byId.values()].sort((a, b) => cmp(a.id, b.id)).map(copyPost));
  }
}

/** A copy of a report, its target, snapshot and resolution copied too, as a row read back would be. */
const copyReport = (r: StoredReport): StoredReport => JSON.parse(JSON.stringify(r)) as StoredReport;

/** The latest filed first, by `filedAt` and then `id`, both descending. */
const latestFirst = (a: StoredReport, b: StoredReport): number =>
  cmp(b.filedAt, a.filedAt) || cmp(b.id, a.id);

/** Whether `report` is open and in `scope`, as the Postgres store's resolve matches in SQL. */
function inReportScope(report: StoredReport, scope: ReportScope): boolean {
  if (report.state !== "open") return false;
  if (scope.filedBefore !== undefined && cmp(report.filedAt, scope.filedBefore) > 0) return false;
  const t = report.target;
  return (
    reportTargetKey(t) === reportTargetKey(scope.target) ||
    (t.type === "item" && t.room === scope.itemsInRoom) ||
    (scope.scoutsOwnedBy !== undefined && report.targetOwner === scope.scoutsOwnedBy)
  );
}

/** In-memory {@link ReportStore}, in the interface's order. */
export class MemoryReportStore implements ReportStore {
  private readonly byId = new Map<string, StoredReport>();

  /** The reporter's open report on `target`, as the unique index finds it. */
  private open(reporter: string, target: StoredReportTarget): StoredReport | undefined {
    const key = reportTargetKey(target);
    return [...this.byId.values()].find(
      (r) => r.state === "open" && r.reporter === reporter && reportTargetKey(r.target) === key,
    );
  }

  file(filing: ReportFiling): Promise<void> {
    // The refusals the primary key and the unique index make.
    if (this.byId.has(filing.id) || this.open(filing.reporter, filing.target)) {
      return Promise.reject(new Error("duplicate report"));
    }
    this.byId.set(filing.id, copyReport({ ...filing, state: "open" }));
    return Promise.resolve();
  }
  refile(
    reporter: DidKey,
    target: StoredReportTarget,
    refiling: ReportRefiling,
  ): Promise<string | undefined> {
    const open = this.open(reporter, target);
    if (open === undefined) return Promise.resolve(undefined);
    const { game: _game, note: _note, ...rest } = open;
    this.byId.set(open.id, copyReport({ ...rest, ...refiling }));
    return Promise.resolve(open.id);
  }
  list(q: ReportListQuery): Promise<ReportPage> {
    const key = q.target === undefined ? undefined : reportTargetKey(q.target);
    const rows = [...this.byId.values()]
      .filter(
        (r) =>
          (q.reporter === undefined || r.reporter === q.reporter) &&
          (key === undefined || reportTargetKey(r.target) === key) &&
          (q.state === undefined || (q.state === "open") === (r.state === "open")) &&
          (q.cursor === undefined ||
            (cmp(r.filedAt, q.cursor.filedAt) || cmp(r.id, q.cursor.id)) < 0),
      )
      .sort(latestFirst)
      .slice(0, q.limit + 1)
      .map((r) => {
        const copy = copyReport(r);
        if (q.withoutSnapshots) delete copy.snapshot;
        return copy;
      });
    return Promise.resolve(toReportPage(rows, q.limit));
  }
  resolveOpen(scope: ReportScope, outcome: ReportOutcome): Promise<number> {
    let n = 0;
    for (const r of [...this.byId.values()]) {
      if (!inReportScope(r, scope)) continue;
      this.byId.set(r.id, copyReport({ ...r, ...outcome }));
      n += 1;
    }
    return Promise.resolve(n);
  }
  countOpen(upTo?: number): Promise<number> {
    const open = [...this.byId.values()].filter((r) => r.state === "open").length;
    return Promise.resolve(upTo === undefined ? open : Math.min(open, upTo));
  }
  countOpenOn(target: StoredReportTarget, reporter: DidKey): Promise<OpenReportCounts> {
    const key = reportTargetKey(target);
    const onTarget = [...this.byId.values()].filter(
      (r) => r.state === "open" && reportTargetKey(r.target) === key,
    );
    return Promise.resolve({
      onTarget: onTarget.length,
      byReporter: onTarget.filter((r) => r.reporter === reporter).length,
    });
  }
  sweepResolved(before: string): Promise<number> {
    let n = 0;
    for (const r of [...this.byId.values()]) {
      if (r.resolution !== undefined && cmp(r.resolution.at, before) < 0) {
        this.byId.delete(r.id);
        n += 1;
      }
    }
    return Promise.resolve(n);
  }
}

/** In-memory {@link BlocklistStore}, in the interface's order (a Map's insertion order is not). */
export class MemoryBlocklistStore implements BlocklistStore {
  private readonly byDid = new Map<string, BlockEntry>();

  put(entry: BlockEntry): Promise<void> {
    this.byDid.set(entry.did, { ...entry });
    return Promise.resolve();
  }
  remove(did: string): Promise<boolean> {
    return Promise.resolve(this.byDid.delete(did));
  }
  all(): Promise<BlockEntry[]> {
    // The interface's order, which a Map's insertion order is not. ISO timestamps sort as strings.
    return Promise.resolve([...this.byDid.values()].sort(byAge).map((e) => ({ ...e })));
  }
}

/** In-memory {@link SettingsStore}, in the interface's key order (a Map's insertion order is not). */
export class MemorySettingsStore implements SettingsStore {
  private readonly byKey = new Map<string, SettingRow>();

  put(row: SettingRow): Promise<void> {
    // Round-trip through the shared codec so the memory twin cannot accept a value the Postgres store
    // would mangle. Parity by construction, not by test.
    const decoded = decodeValue(encodeValue(row.value));
    this.byKey.set(row.key, { ...row, value: decoded.ok ? decoded.value : undefined });
    return Promise.resolve();
  }
  remove(key: string): Promise<boolean> {
    return Promise.resolve(this.byKey.delete(key));
  }
  all(): Promise<SettingRow[]> {
    const rows = [...this.byKey.values()].sort((a, b) => cmp(a.key, b.key));
    // `value` can be a string[], so a spread would still share it with the stored row.
    return Promise.resolve(structuredClone(rows));
  }
}

/** In-memory {@link ProfileStore}. */
export function memoryProfiles(): ProfileStore {
  const byId = new Map<string, ProfileRecord>();
  return {
    put(record) {
      byId.set(record.id, structuredClone(record));
      return Promise.resolve();
    },
    all() {
      return Promise.resolve(structuredClone([...byId.values()]));
    },
    count() {
      return Promise.resolve([...byId.values()].filter((r) => r.profile !== undefined).length);
    },
  };
}

/** In-memory {@link MailboxStore}. */
export function memoryMailbox(): MailboxStore {
  const rows: StoredMessage[] = [];
  const byNonce = new Map<string, string>(); // [sender, nonce] -> message id
  const toDto = (m: StoredMessage): MailboxMessage => ({
    id: m.id,
    from: m.from,
    body: m.body,
    receivedAt: m.receivedAt,
    expiresAt: m.expiresAt,
  });
  return {
    send(msg, nonce) {
      const key = JSON.stringify([msg.from, nonce]);
      const existing = byNonce.get(key);
      if (existing !== undefined) return Promise.resolve({ id: existing, deduped: true });
      byNonce.set(key, msg.id);
      rows.push({ ...msg });
      return Promise.resolve({ id: msg.id, deduped: false });
    },
    fetch(to, game, nowIso) {
      return Promise.resolve(
        rows
          .filter((m) => m.to === to && m.game === game && m.expiresAt > nowIso)
          .sort((a, b) => cmp(a.receivedAt, b.receivedAt))
          .map(toDto),
      );
    },
    ack(to, game, ids) {
      const wanted = new Set(ids);
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r && r.to === to && r.game === game && wanted.has(r.id)) {
          rows.splice(i, 1);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
    sweepExpired(nowIso) {
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r && r.expiresAt <= nowIso) {
          rows.splice(i, 1);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
  };
}

/** In-memory {@link MediaStore}. */
export function memoryMedia(): MediaStore {
  const byHash = new Map<string, MediaRecord>();
  return {
    put(rec) {
      if (byHash.has(rec.hash)) return Promise.resolve({ existed: true });
      byHash.set(rec.hash, { ...rec });
      return Promise.resolve({ existed: false });
    },
    get(hash) {
      const r = byHash.get(hash);
      return Promise.resolve(r && { ...r });
    },
    totalBytesFor(owner) {
      let total = 0;
      for (const r of byHash.values()) if (r.owner === owner) total += r.size;
      return Promise.resolve(total);
    },
    touch(hash, nowIso) {
      const r = byHash.get(hash);
      if (r) r.lastAccessAt = nowIso;
      return Promise.resolve();
    },
    list(query) {
      // Mirror the SQL keyset semantics exactly so the parity suite agrees:
      // filter → sort (<key> DESC, hash DESC) → drop rows at/before the cursor → page. The keyset key
      // comes from the same MEDIA_SORTS map the Postgres store reads, and one comparison serves both
      // the sort and the cursor, as the ORDER BY and the `<` share the columns' collation there.
      const key = MEDIA_SORTS[query.sort].value;
      const keyCmp = (x: string | number, y: string | number): number =>
        typeof x === "number" && typeof y === "number" ? x - y : cmp(String(x), String(y));
      const rowCmp = (x: MediaRecord | MediaCursor, y: MediaRecord | MediaCursor): number =>
        keyCmp(key(x), key(y)) || cmp(x.hash, y.hash);
      let rows = [...byHash.values()];
      if (query.owner !== undefined) rows = rows.filter((r) => r.owner === query.owner);
      if (query.type !== undefined) rows = rows.filter((r) => r.type === query.type);
      if (query.reviewed === "unreviewed") rows = rows.filter((r) => r.reviewedAt === null);
      else if (query.reviewed === "reviewed") rows = rows.filter((r) => r.reviewedAt !== null);
      rows.sort((a, b) => rowCmp(b, a)); // (key, hash) DESC
      const c = query.cursor;
      if (c) rows = rows.filter((r) => rowCmp(r, c) < 0);
      const page = toMediaListPage(rows, query.limit);
      return Promise.resolve({ ...page, items: page.items.map((r) => ({ ...r })) });
    },
    setReviewed(hash, reviewedBy, reviewedAt) {
      const r = byHash.get(hash);
      if (r) {
        r.reviewedAt = reviewedAt;
        r.reviewedBy = reviewedBy;
      }
      return Promise.resolve(r !== undefined);
    },
    delete(hash) {
      return Promise.resolve(byHash.delete(hash));
    },
    stats() {
      let bytes = 0;
      let unreviewed = 0;
      for (const r of byHash.values()) {
        bytes += r.size;
        if (r.reviewedAt === null) unreviewed += 1;
      }
      return Promise.resolve({ objects: byHash.size, bytes, unreviewed });
    },
  };
}

/** In-memory {@link NonceStore}. */
export function memoryNonces(): NonceStore {
  const byNonce = new Map<string, { result: string; expiresAt: string }>();
  const id = (key: NonceKey): string => JSON.stringify([key.actor, key.op, key.nonce]);
  return {
    get(key, nowIso) {
      const row = byNonce.get(id(key));
      return Promise.resolve(row && row.expiresAt > nowIso ? { result: row.result } : undefined);
    },
    put(key, result, expiresAt) {
      if (!byNonce.has(id(key))) byNonce.set(id(key), { result, expiresAt }); // ON CONFLICT DO NOTHING
      return Promise.resolve();
    },
    sweepExpired(nowIso) {
      let n = 0;
      for (const [k, v] of byNonce) {
        if (v.expiresAt <= nowIso) {
          byNonce.delete(k);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
  };
}

/** In-memory {@link GeocodeCacheStore}. */
export function memoryGeocodeCache(): GeocodeCacheStore {
  const byKey = new Map<string, { result: GeocodeResult; expiresAt: string }>();
  return {
    get(cellKey, nowIso) {
      const row = byKey.get(cellKey);
      return Promise.resolve(
        row && row.expiresAt > nowIso ? structuredClone(row.result) : undefined,
      );
    },
    put(cellKey, result, expiresAt) {
      byKey.set(cellKey, { result: structuredClone(result), expiresAt });
      return Promise.resolve();
    },
    sweepExpired(nowIso) {
      let n = 0;
      for (const [k, v] of byKey) {
        if (v.expiresAt <= nowIso) {
          byKey.delete(k);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
  };
}

/** In-memory {@link BackupRunStore}, refusing a second live run as the partial index does. */
export class MemoryBackupRunStore implements BackupRunStore {
  private readonly runs = new Map<string, BackupRun>();

  create(run: BackupRun): Promise<boolean> {
    const live = [...this.runs.values()].some(
      (r) => r.status === "queued" || r.status === "running",
    );
    if (live) return Promise.resolve(false);
    this.runs.set(run.id, structuredClone(run));
    return Promise.resolve(true);
  }

  update(id: string, patch: BackupRunPatch): Promise<void> {
    const run = this.runs.get(id);
    if (run) this.runs.set(id, { ...run, ...structuredClone(patch) });
    return Promise.resolve();
  }

  get(id: string): Promise<BackupRun | undefined> {
    const run = this.runs.get(id);
    return Promise.resolve(run && structuredClone(run));
  }

  recent(limit: number): Promise<BackupRun[]> {
    const newest = [...this.runs.values()].sort((a, b) => cmp(b.id, a.id));
    return Promise.resolve(structuredClone(newest.slice(0, limit)));
  }

  hasDone(kind: BackupRun["kind"]): Promise<boolean> {
    return Promise.resolve(
      [...this.runs.values()].some((r) => r.kind === kind && r.status === "done"),
    );
  }

  failActive(error: string, finishedAt: string): Promise<number> {
    let closed = 0;
    for (const [id, run] of this.runs) {
      if (run.status !== "queued" && run.status !== "running") continue;
      this.runs.set(id, { ...run, status: "failed", error, finishedAt });
      closed += 1;
    }
    return Promise.resolve(closed);
  }
}

/** In-memory {@link AppDataStore}. */
export class MemoryAppDataStore implements AppDataStore {
  readonly saves = new Map<string, AppDataRecord>();
  readonly bodies = new Map<string, Buffer>();
  private readonly lists = new Map<string, StoredReaders & { account: DidKey }>();
  private readonly deletions = new Map<DidKey, StoredDeleteAll>();
  /** Object id to the time it was listed. */
  private readonly listed = new Map<string, string>();

  private id = ({ account, game, name }: AppDataKey): string => `${account} ${game} ${name}`;
  private byName = (a: AppDataRecord, b: AppDataRecord): number => cmp(this.id(a), this.id(b));
  private all = (): AppDataRecord[] => [...this.saves.values()];
  private used = (): string[] => this.all().flatMap((r) => r.object ?? []);

  read(account: DidKey, game: string): Promise<AppDataGame> {
    const readers = this.lists.get(`${account} ${game}`);
    const deletedAll = this.deletions.get(account);
    return Promise.resolve({
      records: this.all()
        .filter((r) => r.account === account && r.game === game)
        .sort(this.byName)
        .map((r) => ({ ...r })),
      ...(readers ? { readers: { list: readers.list, activeAt: readers.activeAt } } : {}),
      ...(deletedAll ? { deletedAll: { ...deletedAll } } : {}),
    });
  }

  usage(account: DidKey): Promise<AppDataUsage> {
    const records = this.all().filter((r) => r.account === account);
    const readerLists = [...this.lists.values()].filter((l) => l.account === account).length;
    return Promise.resolve({
      saves: records.filter((r) => r.hash !== null).length,
      bytes: records.reduce((sum, r) => sum + r.size, 0),
      readerLists,
      known: records.length > 0 || readerLists > 0 || this.deletions.has(account),
    });
  }

  body(key: AppDataKey): Promise<Buffer | undefined> {
    return Promise.resolve(this.bodies.get(this.id(key)));
  }

  put(record: AppDataRecord, body: Buffer | null, keepDeletions: number): Promise<void> {
    const id = this.id(record);
    this.swapObject(this.saves.get(id)?.object ?? null, record.object, record.usedAt);
    this.saves.set(id, { ...record });
    this.replaceBody(id, body);
    if (record.hash === null) {
      this.all()
        .filter((r) => r.account === record.account && r.hash === null)
        .sort((a, b) => cmp(b.usedAt, a.usedAt) || this.byName(a, b))
        .slice(keepDeletions)
        .forEach((r) => this.saves.delete(this.id(r)));
    }
    return Promise.resolve();
  }

  move(from: AppDataSaveRow, to: AppDataPlace, body: Buffer | null, now: string): Promise<boolean> {
    const held = this.asRead(from);
    if (!held) return Promise.resolve(false);
    Object.assign(held, to);
    this.replaceBody(this.id(from), body);
    this.swapObject(from.object, to.object, now);
    return Promise.resolve(true);
  }

  remove(record: AppDataRecord, now: string): Promise<boolean> {
    if (!this.asRead(record)) return Promise.resolve(false);
    this.drop(record, now);
    return Promise.resolve(true);
  }

  deleteAll(
    account: DidKey,
    stored: StoredDeleteAll,
  ): Promise<{ saves: number; objects: string[] }> {
    const records = this.all().filter((r) => r.account === account);
    for (const record of records) this.drop(record, stored.activeAt);
    this.deletions.set(account, { ...stored });
    return Promise.resolve({
      saves: records.filter((r) => r.hash !== null).length,
      objects: records.flatMap((r) => r.object ?? []).sort(cmp),
    });
  }

  putReaders(account: DidKey, game: string, readers: StoredReaders): Promise<void> {
    this.lists.set(`${account} ${game}`, { ...readers, account });
    return Promise.resolve();
  }

  touch(
    account: DidKey,
    game: string,
    now: string,
    { names, used }: { names?: readonly string[]; used?: boolean },
  ): Promise<void> {
    const list = this.lists.get(`${account} ${game}`);
    if (list) list.activeAt = now;
    const deletedAll = this.deletions.get(account);
    if (deletedAll) deletedAll.activeAt = now;
    for (const r of this.saves.values()) {
      if (r.account !== account || r.game !== game) continue;
      if (names && !names.includes(r.name)) continue;
      r.activeAt = now;
      if (used) r.usedAt = now;
    }
    return Promise.resolve();
  }

  totals(): Promise<AppDataTotals> {
    const saves = this.all().filter((r) => r.hash !== null);
    const bytes = (tier: string): number =>
      saves.filter((r) => r.tier === tier).reduce((sum, r) => sum + r.size, 0);
    return Promise.resolve({
      saves: saves.length,
      hotBytes: bytes("hot"),
      coldBytes: bytes("cold"),
    });
  }

  async tierBytes(tier: AppDataTier): Promise<number> {
    const { hotBytes, coldBytes } = await this.totals();
    return tier === "hot" ? hotBytes : coldBytes;
  }

  idle(limit: number, before?: string): Promise<AppDataSaveRow[]> {
    return this.longestUnused(
      (r) => r.tier === "hot" && (before === undefined || r.usedAt < before),
      limit,
    );
  }

  unplaced(limit: number): Promise<AppDataSaveRow[]> {
    return this.longestUnused((r) => r.tier === "cold" && r.object === null, limit);
  }

  expire(before: string, limit: number, now: string): Promise<number> {
    const due = this.all()
      .filter((r) => r.activeAt < before)
      .sort((a, b) => cmp(a.activeAt, b.activeAt))
      .slice(0, limit);
    for (const record of due) this.drop(record, now);
    for (const [key, l] of this.lists) if (l.activeAt < before) this.lists.delete(key);
    for (const [key, d] of this.deletions) if (d.activeAt < before) this.deletions.delete(key);
    return Promise.resolve(due.length);
  }

  reserve(object: string, now: string): Promise<void> {
    if (!this.listed.has(object)) this.listed.set(object, now);
    return Promise.resolve();
  }

  objectsAfter(object: string, limit: number): Promise<string[]> {
    const others = this.used()
      .filter((other) => other !== object)
      .sort(cmp);
    const after = others.filter((other) => cmp(other, object) > 0);
    const before = others.filter((other) => cmp(other, object) < 0);
    return Promise.resolve([...after, ...before].slice(0, limit));
  }

  garbage(limit: number, before?: string): Promise<string[]> {
    const used = new Set(this.used());
    return Promise.resolve(
      [...this.listed]
        .filter(([object, at]) => !used.has(object) && (before === undefined || at < before))
        .sort((a, b) => cmp(a[1], b[1]) || cmp(a[0], b[0]))
        .slice(0, limit)
        .map(([object]) => object),
    );
  }

  forget(object: string): Promise<void> {
    this.listed.delete(object);
    return Promise.resolve();
  }

  /** The save as `record` read it, or undefined when it changed since. */
  private asRead(record: AppDataSaveRow): AppDataRecord | undefined {
    const held = this.saves.get(this.id(record));
    return held?.recordHash === record.recordHash && held.object === record.object
      ? held
      : undefined;
  }

  private longestUnused(
    keep: (r: AppDataRecord) => boolean,
    limit: number,
  ): Promise<AppDataSaveRow[]> {
    return Promise.resolve(
      this.all()
        .filter((r) => r.hash !== null && keep(r))
        .sort((a, b) => cmp(a.usedAt, b.usedAt) || this.byName(a, b))
        .slice(0, limit)
        .map(({ header: _, ...row }) => row),
    );
  }

  private drop(record: AppDataRecord, now: string): void {
    const id = this.id(record);
    this.saves.delete(id);
    this.bodies.delete(id);
    this.swapObject(record.object, null, now);
  }

  private replaceBody(id: string, body: Buffer | null): void {
    if (body === null) this.bodies.delete(id);
    else this.bodies.set(id, body);
  }

  private swapObject(previous: string | null, next: string | null, now: string): void {
    if (previous === next) return;
    if (next !== null) this.listed.delete(next);
    if (previous !== null) void this.reserve(previous, now);
  }
}
