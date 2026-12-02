import { buildProfile, createAccount, signUtf8, verifyProfile } from "@beaconsgg/identity";
import { canonicalJson, type ProfileDoc } from "@beaconsgg/protocol-types";
import { beforeEach, describe, expect, it } from "vitest";
import { PgProfileStore } from "../stores/profile.pg.store";
import type { ProfileRecord, ProfileStore } from "../stores/profile-store";
import { memoryProfiles } from "./memory-stores";
import { pgTwin, type StoreTwin } from "./pg-twin";

/**
 * Durability of the revocation registry: a published profile — and therefore a device revocation —
 * survives a restart. Parametrized over Postgres, where a reopen is a fresh store on the same
 * database, and the memory fake the service suites use.
 */

function profile(id: string, version: number, revoked: string[] = []): ProfileRecord {
  // The store treats a ProfileDoc as opaque JSON past its `proof`, which marks a held profile.
  const proof = { type: "Ed25519", key: id, sig: "x" };
  const doc = { id, version, revoked, proof } as unknown as ProfileDoc;
  return { id: doc.id, version, profile: doc, keptRevoked: [] };
}

/** What a removal leaves: the account, the version and the kept revocations, with no profile. */
function removed(id: string, version: number, keptRevoked: string[] = []): ProfileRecord {
  return {
    id: id as ProfileRecord["id"],
    version,
    keptRevoked: keptRevoked as ProfileRecord["keptRevoked"],
  };
}

/**
 * The fake the service suites run on. Its reopen is the same map, which is all a service restart
 * over it can mean; the durable half of each case is Postgres's.
 */
function memoryBackend(): StoreTwin<ProfileStore> {
  let store = memoryProfiles();
  return {
    name: "memory",
    open: (): Promise<ProfileStore> => Promise.resolve(store),
    reset(): Promise<void> {
      store = memoryProfiles();
      return Promise.resolve();
    },
  };
}

const pg = pgTwin((pool) => new PgProfileStore(pool), ["profiles"]);
const backends: StoreTwin<ProfileStore>[] = [memoryBackend(), { ...pg, name: "PgProfileStore" }];

describe.each(backends)("ProfileStore durability — $name", (backend) => {
  beforeEach(() => backend.reset());

  it("a published profile (and its revocations) survives a reopen", async () => {
    const a = await backend.open();
    await a.put(profile("did:key:acct1", 2, ["did:key:deviceX"]));

    const b = await backend.open();
    const all = await b.all();
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe("did:key:acct1");
    expect((all[0]?.profile as unknown as { revoked: string[] }).revoked).toContain(
      "did:key:deviceX",
    );
  });

  it("keeps a newer app's field through a reopen, still verifiable", async () => {
    // Postgres keeps the doc as JSONB, which reorders keys; the signature is over canonical JSON.
    const account = createAccount();
    const { proof: _p, ...body } = buildProfile(account, { version: 3, devices: [] });
    const newer = { ...body, pronouns: "they/them" };
    const sig = signUtf8(canonicalJson(newer), account.root.privateKey);
    const doc = { ...newer, proof: { type: "Ed25519", key: account.did, sig } } as ProfileDoc;
    const a = await backend.open();
    await a.put({ id: doc.id, version: doc.version, profile: doc, keptRevoked: [] });

    const [stored] = await (await backend.open()).all();
    expect(stored?.profile).toMatchObject({ pronouns: "they/them" });
    expect(verifyProfile(stored?.profile)).toBe(true);
  });

  it("upserts by account id (latest write wins)", async () => {
    const s = await backend.open();
    await s.put(profile("did:key:acct1", 1));
    await s.put(profile("did:key:acct1", 5, ["did:key:deviceY"]));
    const all = await s.all();
    expect(all).toHaveLength(1);
    expect(all[0]?.version).toBe(5);
  });

  it("keeps a removal's record through a reopen, and counts only the profiles held", async () => {
    const a = await backend.open();
    await a.put(profile("did:key:acct1", 2, ["did:key:deviceX"]));
    await a.put(profile("did:key:acct2", 1));
    await a.put(removed("did:key:acct1", 3, ["did:key:deviceX"]));
    const b = await backend.open();
    const byId = new Map((await b.all()).map((r) => [r.id, r]));
    expect(byId.get("did:key:acct1" as ProfileRecord["id"])).toEqual(
      removed("did:key:acct1", 3, ["did:key:deviceX"]),
    );
    expect(await b.count()).toBe(1);

    // Publishing again clears the removal and keeps the revocations it kept.
    const back = { ...profile("did:key:acct1", 4), keptRevoked: ["did:key:deviceX"] };
    await b.put(back as ProfileRecord);
    const [again] = (await (await backend.open()).all()).filter((r) => r.id === "did:key:acct1");
    expect(again).toEqual(back);
    expect(await b.count()).toBe(2);
  });

  it("copies in and out: changing a profile after put, or after all, does not reach the store", async () => {
    const s = await backend.open();
    const doc = profile("did:key:acct1", 2, ["did:key:deviceX"]);
    await s.put(doc);
    (doc.profile as unknown as { revoked: string[] }).revoked.push("did:key:deviceY");
    const [read] = await s.all();
    (read?.profile as unknown as { revoked: string[] }).revoked.length = 0;
    expect(await s.all()).toEqual([profile("did:key:acct1", 2, ["did:key:deviceX"])]);
  });
});

describe("PgProfileStore across a rollback to a build without the removal columns", () => {
  beforeEach(() => pg.reset());

  it("leaves a removed row whose doc an older build reads revocations from", async () => {
    await (await pg.open()).put(removed("did:key:acct1", 3, ["did:key:deviceX"]));
    // A build before 0033 reads `doc` alone. The statement raises unless the doc lists the device.
    await pg.query(
      "DO $$ BEGIN IF NOT (SELECT doc->'revoked' ? 'did:key:deviceX' FROM profiles " +
        "WHERE id = 'did:key:acct1') THEN RAISE EXCEPTION 'revoked list missing'; END IF; END $$",
    );
  });

  it("reads a profile an older build wrote over a removed row as held", async () => {
    const s = await pg.open();
    await s.put(removed("did:key:acct1", 3, ["did:key:deviceX"]));
    // The older build's upsert sets `doc` only, so `kept_revoked` stays.
    const back = { id: "did:key:acct1", version: 4, proof: { sig: "x" } };
    await pg.query("UPDATE profiles SET doc = $1 WHERE id = 'did:key:acct1'", [
      JSON.stringify(back),
    ]);
    const [read] = await s.all();
    expect(read).toEqual({
      id: "did:key:acct1",
      version: 4,
      profile: back,
      keptRevoked: ["did:key:deviceX"],
    });
    expect(await s.count()).toBe(1);
  });
});
