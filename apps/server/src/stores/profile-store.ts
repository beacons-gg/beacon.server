import type { DidKey, ProfileDoc } from "@beaconsgg/protocol-types";

/**
 * What the published-profile registry holds for one account (beacon.core `doc/spec/identity.md`
 * §6 and §6.3): the latest accepted profile, or the record a removal leaves in its place.
 */
export interface ProfileRecord {
  /** The account's did:key. */
  id: DidKey;
  /** The latest accepted profile, absent once the player removed it. */
  profile?: ProfileDoc;
  /** The high-water version: the profile's, or the removal's. */
  version: number;
  /**
   * The devices a removed profile revoked. A removal keeps them, and they stay refused after the
   * player publishes again, since a client can't read the removed list back to carry it forward. Also
   * the devices a blocked account revoked in a profile this server did not take.
   */
  keptRevoked: DidKey[];
}

/**
 * Durable persistence for the published-profile registry (beacon.core `doc/spec/identity.md` §6) —
 * the thing that gives offline revocation *teeth*. Without it, a restart drops every published
 * profile and a revoked device silently becomes valid again until re-published. `ProfilesService`
 * keeps an in-memory write-through cache over this so the per-op `isDeviceRevoked` consult stays
 * synchronous, rehydrating from {@link all} on boot.
 *
 * {@link PgProfileStore} implements it, and the service suites run on an in-memory fake
 * (`__tests__/memory-stores.ts`) held to the same parity suite. Writes are async, so the
 * interface is promise-based.
 */
export interface ProfileStore {
  /** Upsert the account's record, keyed by `id`. */
  put(record: ProfileRecord): Promise<void>;
  /** Every record, removed ones included: read once on boot to rehydrate the in-memory registry. */
  all(): Promise<ProfileRecord[]>;
  /** The profiles held, removed ones left out: a cheap count for `admin.status` (`doc/spec/admin-api.md` §3). */
  count(): Promise<number>;
}
