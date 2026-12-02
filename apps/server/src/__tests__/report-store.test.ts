import type { DidKey } from "@beaconsgg/protocol-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { ReportFiling, ReportStore, StoredReportTarget } from "../stores/report-store";
import { PgReportStore } from "../stores/report.pg.store";
import { MemoryReportStore } from "./memory-stores";
import { memoryTwin, pgTwin, type StoreTwin } from "./pg-twin";

/**
 * The report store (`0032_reports`, `doc/spec/admin-api.md` §8), run against Postgres and the memory
 * store the service suites use: one open report per reporter and target, the filters and keyset
 * paging of the lists, resolving a target's open reports, the open count and the retention sweep.
 */

const ANA = "did:key:zAna" as DidKey;
const BEN = "did:key:zBen" as DidKey;
const ADMIN = "did:key:zAdmin" as DidKey;
const ROOM: StoredReportTarget = { type: "room", room: "jar1" };
const ITEM: StoredReportTarget = { type: "item", room: "jar1", unique: "gem" };
const PLAYER: StoredReportTarget = { type: "player", did: "did:key:zMallory" as DidKey };

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function filing(id: string, over: Partial<ReportFiling> = {}): ReportFiling {
  return {
    id,
    reporter: ANA,
    target: ROOM,
    reason: "spam",
    snapshot: { type: "jar", policy: { kind: "jar" } },
    filedAt: at(0),
    ...over,
  };
}

const dismissed = (minute: number) => ({
  state: "dismissed" as const,
  resolution: { action: "none" as const, by: ADMIN, at: at(minute) },
});

const twins: StoreTwin<ReportStore>[] = [
  memoryTwin(() => new MemoryReportStore()),
  pgTwin((pool) => new PgReportStore(pool), ["reports"]),
];

describe.each(twins)("ReportStore parity ($name)", (twin) => {
  beforeEach(() => twin.reset());

  it("keeps every field, and a report without its optional fields comes back without them", async () => {
    const store = await twin.open();
    const full = filing("01JZ0000000000000000000001", {
      game: "kites",
      note: "rude name",
      targetOwner: "did:key:zMallory" as DidKey,
    });
    await store.file(full);
    await store.file(filing("01JZ0000000000000000000002", { reporter: BEN }));
    const { reports } = await store.list({ limit: 10 });
    expect(reports).toEqual([
      { ...filing("01JZ0000000000000000000002", { reporter: BEN }), state: "open" },
      { ...full, state: "open" },
    ]);
    expect(reports[0]).not.toHaveProperty("game");
    expect(reports[0]).not.toHaveProperty("note");
    expect(reports[0]).not.toHaveProperty("resolution");
  });

  it("refuses a second open report by a reporter on a target", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await expect(store.file(filing("01JZ0000000000000000000002"))).rejects.toThrow();
    expect((await store.list({ limit: 10 })).reports).toHaveLength(1);
  });

  it("keeps a report per target and per reporter, and an item apart from its room", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await store.file(filing("01JZ0000000000000000000002", { target: ITEM }));
    await store.file(filing("01JZ0000000000000000000003", { reporter: BEN }));
    expect((await store.list({ limit: 10 })).reports).toHaveLength(3);
    expect(await store.countOpen()).toBe(3);
  });

  it("a filing after the report was resolved is a new report", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    expect(await store.resolveOpen({ target: ROOM }, dismissed(1))).toBe(1);
    await store.file(filing("01JZ0000000000000000000002", { filedAt: at(2) }));
    const { reports } = await store.list({ limit: 10 });
    expect(reports.map((r) => [r.id, r.state])).toEqual([
      ["01JZ0000000000000000000002", "open"],
      ["01JZ0000000000000000000001", "dismissed"],
    ]);
  });

  it("resolves every open report on a target and no other, keeping the resolution", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await store.file(filing("01JZ0000000000000000000002", { reporter: BEN }));
    await store.file(filing("01JZ0000000000000000000003", { target: PLAYER }));
    const outcome = {
      state: "actioned" as const,
      resolution: { action: "roomRemoved" as const, by: ADMIN, at: at(3), note: "gone" },
    };
    expect(await store.resolveOpen({ target: { type: "room", room: "jar1" } }, outcome)).toBe(2);
    expect(await store.resolveOpen({ target: ROOM }, outcome)).toBe(0);
    expect(await store.countOpen()).toBe(1);
    const resolved = await store.list({ state: "resolved", limit: 10 });
    expect(resolved.reports.map((r) => r.id)).toEqual([
      "01JZ0000000000000000000002",
      "01JZ0000000000000000000001",
    ]);
    expect(resolved.reports[0]).toMatchObject(outcome);
    const open = await store.list({ state: "open", limit: 10 });
    expect(open.reports.map((r) => r.id)).toEqual(["01JZ0000000000000000000003"]);
  });

  it("filters by reporter and by target", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await store.file(filing("01JZ0000000000000000000002", { reporter: BEN }));
    await store.file(filing("01JZ0000000000000000000003", { target: ITEM }));
    const ids = async (q: Parameters<ReportStore["list"]>[0]) =>
      (await store.list(q)).reports.map((r) => r.id);
    expect(await ids({ reporter: BEN, limit: 10 })).toEqual(["01JZ0000000000000000000002"]);
    expect(await ids({ target: ROOM, limit: 10 })).toEqual([
      "01JZ0000000000000000000002",
      "01JZ0000000000000000000001",
    ]);
    expect(await ids({ target: ITEM, reporter: ANA, limit: 10 })).toEqual([
      "01JZ0000000000000000000003",
    ]);
  });

  it("pages the latest filed first, by filedAt and then id in byte order", async () => {
    const store = await twin.open();
    // `0b` and `0C` split byte order (`0C` first) from a linguistic collation (`0b` first).
    const rows: [string, number][] = [
      ["01JZ0000000000000000000A", 1],
      ["01JZ00000000000000000000b", 2],
      ["01JZ00000000000000000000C", 2],
      ["01JZ0000000000000000000D", 3],
    ];
    for (const [id, minute] of rows) {
      await store.file(filing(id, { target: { type: "scout", unique: id }, filedAt: at(minute) }));
    }
    const first = await store.list({ limit: 3 });
    expect(first.reports.map((r) => r.id)).toEqual([
      "01JZ0000000000000000000D",
      "01JZ00000000000000000000b",
      "01JZ00000000000000000000C",
    ]);
    expect(first.nextCursor).toEqual({ filedAt: at(2), id: "01JZ00000000000000000000C" });
    const second = await store.list({ limit: 3, cursor: first.nextCursor! });
    expect(second.reports.map((r) => r.id)).toEqual(["01JZ0000000000000000000A"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("sweeps resolved reports resolved before the cutoff, and never an open one", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await store.resolveOpen({ target: ROOM }, dismissed(1));
    await store.file(filing("01JZ0000000000000000000002", { target: ITEM }));
    await store.resolveOpen({ target: ITEM }, dismissed(10));
    // An open report filed long ago stays whatever the cutoff.
    await store.file(filing("01JZ0000000000000000000003", { target: PLAYER }));
    expect(await store.sweepResolved(at(5))).toBe(1);
    expect(await store.sweepResolved(at(60))).toBe(1);
    expect((await store.list({ limit: 10 })).reports.map((r) => r.id)).toEqual([
      "01JZ0000000000000000000003",
    ]);
  });

  it("refiles a reporter's open report keeping its snapshot, and only an open one", async () => {
    const store = await twin.open();
    const refiling = { reason: "hate" as const, filedAt: at(5) };
    expect(await store.refile(ANA, ROOM, refiling)).toBeUndefined();
    const first = filing("01JZ0000000000000000000001", { game: "kites", note: "first" });
    await store.file(first);
    expect(await store.refile(BEN, ROOM, refiling)).toBeUndefined();
    expect(await store.refile(ANA, ROOM, refiling)).toBe("01JZ0000000000000000000001");
    const { game: _game, note: _note, ...kept } = first;
    expect((await store.list({ limit: 10 })).reports).toEqual([
      { ...kept, ...refiling, state: "open" },
    ]);

    await store.resolveOpen({ target: ROOM }, dismissed(6));
    expect(await store.refile(ANA, ROOM, refiling)).toBeUndefined();
  });

  it("leaves the snapshots out of a list that asks", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    const [row] = (await store.list({ limit: 10, withoutSnapshots: true })).reports;
    expect(row).toMatchObject({ id: "01JZ0000000000000000000001", reason: "spam" });
    expect(row).not.toHaveProperty("snapshot");
  });

  it("counts open reports in total, up to a cap, and on one target by one reporter", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001"));
    await store.file(filing("01JZ0000000000000000000002", { reporter: BEN }));
    await store.file(filing("01JZ0000000000000000000003", { target: ITEM }));
    await store.file(filing("01JZ0000000000000000000004", { target: PLAYER }));
    await store.resolveOpen({ target: ITEM }, dismissed(1));
    expect(await store.countOpen()).toBe(3);
    expect(await store.countOpen(2)).toBe(2);
    expect(await store.countOpen(10)).toBe(3);
    expect(await store.countOpenOn(ROOM, BEN)).toEqual({ onTarget: 2, byReporter: 1 });
    expect(await store.countOpenOn(ROOM, ADMIN)).toEqual({ onTarget: 2, byReporter: 0 });
    expect(await store.countOpenOn(ITEM, ANA)).toEqual({ onTarget: 0, byReporter: 0 });
  });

  it("cascades to the items in a room, and to the scouts a player owns", async () => {
    const store = await twin.open();
    const scout = (unique: string, owner: string): Partial<ReportFiling> => ({
      target: { type: "scout", unique },
      targetOwner: owner as DidKey,
    });
    await store.file(filing("01JZ0000000000000000000001"));
    await store.file(filing("01JZ0000000000000000000002", { target: ITEM }));
    await store.file(
      filing("01JZ0000000000000000000003", {
        target: { type: "item", room: "jar2", unique: "gem" },
      }),
    );
    // A room named like an item's `unique` is not that item's room.
    await store.file(
      filing("01JZ0000000000000000000004", {
        target: { type: "item", room: "gem", unique: "jar1" },
      }),
    );
    await store.file(filing("01JZ0000000000000000000005", scout("s1", "did:key:zMallory")));
    await store.file(filing("01JZ0000000000000000000006", scout("s2", "did:key:zOther")));
    await store.file(filing("01JZ0000000000000000000007", { target: PLAYER }));

    expect(await store.resolveOpen({ target: ROOM, itemsInRoom: "jar1" }, dismissed(1))).toBe(2);
    expect(
      await store.resolveOpen(
        { target: PLAYER, scoutsOwnedBy: "did:key:zMallory" as DidKey },
        dismissed(2),
      ),
    ).toBe(2);
    const open = await store.list({ state: "open", limit: 10 });
    expect(open.reports.map((r) => r.id)).toEqual([
      "01JZ0000000000000000000006",
      "01JZ0000000000000000000004",
      "01JZ0000000000000000000003",
    ]);
  });

  it("closes only the reports filed at or before filedBefore, cascades included", async () => {
    const store = await twin.open();
    await store.file(filing("01JZ0000000000000000000001", { filedAt: at(1) }));
    await store.file(filing("01JZ0000000000000000000002", { reporter: BEN, filedAt: at(3) }));
    await store.file(filing("01JZ0000000000000000000003", { target: ITEM, filedAt: at(2) }));
    await store.file(
      filing("01JZ0000000000000000000004", { reporter: BEN, target: ITEM, filedAt: at(4) }),
    );
    const scope = { target: ROOM, itemsInRoom: "jar1", filedBefore: at(2) };
    expect(await store.resolveOpen(scope, dismissed(5))).toBe(2);
    const open = await store.list({ state: "open", limit: 10 });
    expect(open.reports.map((r) => r.id)).toEqual([
      "01JZ0000000000000000000004",
      "01JZ0000000000000000000002",
    ]);
    expect(await store.resolveOpen({ target: ROOM, itemsInRoom: "jar1" }, dismissed(6))).toBe(2);
  });
});
