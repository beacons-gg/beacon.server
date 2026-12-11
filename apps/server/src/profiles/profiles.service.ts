import {
  acceptProfile,
  acceptProfileRemoval,
  isDeviceRevoked,
  type HeldProfile,
} from "@beaconsgg/identity";
import {
  canonicalJson,
  conformsTo,
  MAX_PROFILE_BYTES,
  MAX_PROFILE_REMOVAL_BYTES,
  profileBytes,
  profileDocReadSchema,
  profileRemovalSchema,
  type DidKey,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { KeyedMutex } from "@beaconsgg/server-runtime";
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from "@nestjs/common";
import { SenderBlocklist } from "../common/blocklist";
import { shutdownWait } from "../common/shutdown-wait";
import type { ServerConfig } from "../config";
import { SERVER_CONFIG } from "../settings/live-config";
import type { ProfileRecord, ProfileStore } from "../stores/profile-store";
import { PROFILE_STORE } from "../stores/store.module";
import type { DeviceRevocations } from "../common/signed-request-gate";

/**
 * Is `body` over `max` bytes of canonical JSON (`MAX_PROFILE_BYTES` for a profile,
 * `MAX_PROFILE_REMOVAL_BYTES` for a removal)? Canonicalizing a body near the JSON limit (several MB) blocks
 * the event loop for about a second, so a native `JSON.stringify` refuses it first: its length is the
 * canonical form's (same escapes and numbers, keys only reordered), in UTF-16 units, which never
 * outnumber the UTF-8 bytes. What passes is small enough to count exactly.
 */
function overCap(body: unknown, max: number): boolean {
  let json: string | undefined;
  try {
    json = JSON.stringify(body);
  } catch {
    return true; // nested past the stack, which the canonicalizer cannot take either
  }
  if ((json?.length ?? 0) > max) return true;
  try {
    return profileBytes(body) > max;
  } catch {
    // Not canonicalizable, so no signature can cover it (`1e400` parses to Infinity): the
    // signature check answers `invalid`, as it did before the cap ran first.
    return false;
  }
}

/**
 * Whether Postgres can store `profile`. JSONB takes neither a NUL nor half a surrogate pair, and a
 * signature can cover both. `JSON.stringify` escapes a surrogate only when the other half is missing.
 */
function storable(profile: ProfileDoc): boolean {
  return !/(?:^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/.test(JSON.stringify(profile));
}

/** What `acceptProfile` and `acceptProfileRemoval` need of a record: the version order. */
function heldOf(record: ProfileRecord | undefined): HeldProfile | undefined {
  return record && { id: record.id, version: record.version, removed: !record.profile };
}

/** A profile write the registry turned down, as the controller maps it to a status. */
export type ProfileRefusal =
  | { ok: false; error: "stale"; version: number }
  | { ok: false; error: "invalid" | "denied" | "tooLarge" };

/**
 * The refusal for a write core's acceptor turned down. Core answers `stale` only over a held
 * record, so `stale` always carries the held version the next write has to pass.
 */
function refusedBy(reason: "invalid" | "stale", held: ProfileRecord | undefined): ProfileRefusal {
  return reason === "stale" && held
    ? { ok: false, error: "stale", version: held.version }
    : { ok: false, error: "invalid" };
}

/**
 * The most revoked devices kept apart from a profile. A full profile lists about 1100, so only an
 * account that keeps dropping whole lists gets here.
 */
const MAX_KEPT_REVOKED = 4096;

/** How long a record that the database refused waits before it is written again. */
const SAVE_AGAIN_MS = 10_000;

/** The most records written again in one round. The rest wait for the next ones. */
const SAVE_AGAIN_MAX = 50;

/**
 * The devices that stay refused whatever the account publishes next: those held and `added`. One that
 * is held is never dropped for a new one.
 */
function keepRevoked(held: ProfileRecord | undefined, added: readonly DidKey[] = []): DidKey[] {
  const kept = held?.keptRevoked ?? [];
  const room = Math.max(MAX_KEPT_REVOKED, kept.length);
  return [...new Set([...kept, ...added])].slice(0, room);
}

/**
 * The published-profile registry (beacon.core `doc/spec/identity.md` §6) — what gives offline
 * revocation *teeth* online. It keeps the latest accepted profile per account, high-water by signed
 * `version` so a replayed pre-revocation profile is rejected (`acceptProfile`). The op pipeline
 * consults `isRevoked` to deny a revoked device's ops.
 *
 * A player's signed removal (§6.3) drops the profile and leaves a {@link ProfileRecord} in its
 * place: the high-water version, so no older copy can be published back, and the revoked devices,
 * which stay refused even after the player publishes again. They also stay refused when a later
 * profile leaves them out.
 *
 * The in-memory map is a **write-through cache** over the durable {@link ProfileStore} (injected
 * from the store factory): reads (`isRevoked`, called per op by the
 * engine) stay synchronous and fast, while every accepted profile is persisted, so **revocations
 * survive a restart** (without persistence a restart un-revokes every revoked device until re-
 * published). Revocation stays online + best-effort + per-server. When constructed without a store
 * (unit tests), it is a pure in-memory registry.
 *
 * A record the database refused is in the map alone, so the next restart would undo it. It is written
 * again when the player sends the same thing again, every {@link SAVE_AGAIN_MS} until it is saved, and
 * once more when the server stops.
 */
@Injectable()
export class ProfilesService implements OnModuleInit, OnModuleDestroy, DeviceRevocations {
  private readonly logger = new Logger("Profiles");
  private readonly records = new Map<DidKey, ProfileRecord>();
  /** The accounts whose record is in {@link records} and not in the store: its write failed or is under way. */
  private readonly unsaved = new Set<DidKey>();
  private saveAgainHandle: ReturnType<typeof setInterval> | undefined;
  /** The round that is running, for a shutdown to wait for. */
  private round: Promise<void> | undefined;
  /** Per-account lock: serializes each write's read→accept→persist so the durable write order can't race. */
  private readonly locks = new KeyedMutex();

  constructor(
    private readonly blocklist: SenderBlocklist,
    @Optional() @Inject(PROFILE_STORE) private readonly store?: ProfileStore,
    @Optional()
    @Inject(SERVER_CONFIG)
    private readonly cfg: Pick<ServerConfig, "writeLocked"> = { writeLocked: false },
  ) {}

  /** Rehydrate the registry from the durable store so revocations survive a restart. */
  async onModuleInit(): Promise<void> {
    if (!this.store) return;
    for (const record of await this.store.all()) this.records.set(record.id, record);
    this.saveAgainHandle = setInterval(() => void this.saveAgain(), SAVE_AGAIN_MS);
    this.saveAgainHandle.unref?.();
  }

  /** Save what is still unsaved before the process ends and the map with it. */
  async onModuleDestroy(): Promise<void> {
    if (this.saveAgainHandle) clearInterval(this.saveAgainHandle);
    // A round that is running may have begun before the last of them, so another follows, over all.
    await shutdownWait(Promise.resolve(this.round).then(() => this.saveRound(Infinity)));
  }

  /**
   * Accept a published profile if it verifies and its `version` advances past the one on file
   * (rollback guard), a removal's included. Returns `stale` with the held version for a
   * non-advancing version, `invalid` for a bad signature or text the database can't store, and
   * `denied` for a blocked account. Every rejection is a returned verdict the controller maps to a
   * status, never a throw, so the return type stays the whole story. An accepted profile is persisted
   * write-through, so the high-water and any revocations are durable.
   *
   * Takes the body exactly as it came off the wire and keeps it that way: the signature covers the
   * whole doc, so a field a newer app added (which this build does not know) is verified, stored
   * and served back with the rest, and a revocation on that doc takes effect here too. The shape
   * check is the read twin's, the rule `verifyProfile` follows on every read. Size is checked first
   * (`tooLarge`, see `MAX_PROFILE_BYTES`).
   */
  async publish(profile: unknown): Promise<{ ok: true; profile: ProfileDoc } | ProfileRefusal> {
    if (overCap(profile, MAX_PROFILE_BYTES)) return { ok: false, error: "tooLarge" };
    if (!conformsTo(profileDocReadSchema, profile)) return { ok: false, error: "invalid" };
    if (!storable(profile)) return { ok: false, error: "invalid" };
    // Serialize per account: without the lock two concurrent publishes for the same id both read the
    // same current profile and their durable `store.put`s can complete out of order, leaving the store
    // on a lower version than memory — so a revocation is lost after a restart's rehydrate.
    return this.locks.run(profile.id, async () => {
      const held = this.records.get(profile.id);
      const accepted = acceptProfile(heldOf(held), profile);
      if (!accepted.ok) {
        // The same profile again, after its write failed: it isn't on file until this write is.
        if (accepted.reason === "stale" && held?.profile && this.unsaved.has(held.id)) {
          if (canonicalJson(profile) === canonicalJson(held.profile)) {
            await this.write(held);
            return this.blocklist.has(held.id)
              ? { ok: false, error: "denied" }
              : { ok: true, profile: held.profile };
          }
        }
        return refusedBy(accepted.reason, held);
      }
      // `acceptProfile` is what makes the id cryptographic: until the doc's self-signature verifies,
      // `profile.id` is a claim anyone could put in a body, so a controller-level block check here
      // would gate on nothing while looking like a control.
      //
      // A blocked account's profile is not taken, but the devices it revokes are. The owner can
      // still read and delete their saves here (`SignedRequestGate.verifyOwner`), and a stolen
      // device must not. Without a record there are no saves, and nothing to keep it on.
      if (this.blocklist.has(accepted.profile.id)) {
        const { revoked = [] } = accepted.profile;
        const unsaved = this.unsaved.has(accepted.profile.id);
        if (held && (unsaved || revoked.some((device) => !this.isRevoked(held.id, device)))) {
          await this.write({ ...held, keptRevoked: keepRevoked(held, revoked) });
        }
        return { ok: false, error: "denied" };
      }
      // A revocation is for good. An app that rebuilds the profile from an old copy, or forgets the
      // list, must not let a lost phone back in.
      const { revoked = [] } = accepted.profile;
      const dropped = held?.profile?.revoked?.filter((device) => !revoked.includes(device));
      await this.write({
        id: accepted.profile.id,
        profile: accepted.profile,
        version: accepted.profile.version,
        keptRevoked: keepRevoked(held, dropped),
      });
      return { ok: true, profile: accepted.profile };
    });
  }

  /**
   * Take a player's signed profile removal (beacon.core `doc/spec/identity.md` §6.3) made out to
   * `host`, this server's own. The profile is replaced by a record of the account, the removal's
   * version and every device the profile revoked, also when nothing was held, so no older copy can
   * be published here later. The same removal sent again is accepted, so a retry works.
   *
   * A blocked account may remove its profile: the removal only lowers what the server holds, and
   * the block is kept apart from the profile.
   */
  async remove(
    removal: unknown,
    host: string,
  ): Promise<{ ok: true; id: DidKey; version: number } | ProfileRefusal> {
    if (overCap(removal, MAX_PROFILE_REMOVAL_BYTES)) return { ok: false, error: "tooLarge" };
    if (!conformsTo(profileRemovalSchema, removal)) return { ok: false, error: "invalid" };
    // The id only picks the lock until `acceptProfileRemoval` verifies the signature over it.
    return this.locks.run(removal.id, async () => {
      const held = this.records.get(removal.id);
      const accepted = acceptProfileRemoval(heldOf(held), removal, host);
      if (!accepted.ok) return refusedBy(accepted.reason, held);
      const { id, version } = accepted.removal;
      // The same removal again (a retry) holds nothing new, but its first write may have failed.
      if (held && !held.profile && held.version === version) {
        if (this.unsaved.has(id)) await this.write(held);
        return { ok: true, id, version };
      }
      await this.write({ id, version, keptRevoked: keepRevoked(held, held?.profile?.revoked) });
      return { ok: true, id, version };
    });
  }

  /**
   * Cache `record` and persist it. The cache goes first, so a revocation is enforced from this
   * moment even if the durable write then fails. The caller holds the account's lock.
   */
  private async write(record: ProfileRecord): Promise<void> {
    this.records.set(record.id, record);
    // Taken out and put back, so an account that keeps failing goes behind the ones still waiting.
    this.unsaved.delete(record.id);
    this.unsaved.add(record.id);
    await this.store?.put(record);
    this.unsaved.delete(record.id);
  }

  /** Write the records again that the database refused, one round at a time. */
  saveAgain(): Promise<void> {
    this.round ??= this.saveRound(SAVE_AGAIN_MAX).finally(() => {
      this.round = undefined;
    });
    return this.round;
  }

  private async saveRound(max: number): Promise<void> {
    let failure: unknown;
    for (const id of [...this.unsaved].slice(0, max)) {
      await this.locks.run(id, async () => {
        const record = this.records.get(id);
        // A request may have saved it while this waited for the lock.
        if (!record || !this.unsaved.has(id)) return;
        // Not while the server is locked read-only: the database may be on its way to another server,
        // or be the one a restore is replacing. Asked before each write, since a slow round can
        // outlast the wait between a restore's lock and its first change.
        if (this.cfg.writeLocked) {
          failure = "the server is locked read-only";
          return;
        }
        // One record that keeps failing must not keep the others waiting.
        await this.write(record).catch((err: unknown) => (failure = err));
      });
    }
    if (failure === undefined) return;
    this.logger.warn(
      `${this.unsaved.size} profile record(s) are not saved yet: ${failure instanceof Error ? failure.message : String(failure)}`,
    );
  }

  /**
   * The latest accepted profile this server holds for `account` (its self-signed doc), or undefined
   * if none is on file or the player removed it. Reads the in-memory map (fully rehydrated on
   * boot), so it's synchronous. The doc is self-signed, so a fetching client verifies it
   * independently — the server is just a copy host (beacon.core `doc/spec/identity.md` §6.2).
   */
  get(account: DidKey): ProfileDoc | undefined {
    return this.records.get(account)?.profile;
  }

  /** Whether this server holds a profile of `account`, or the record that the player removed it. */
  standing(account: DidKey): "held" | "removed" | "unknown" {
    const record = this.records.get(account);
    if (!record) return "unknown";
    return record.profile ? "held" : "removed";
  }

  /** Every account with a profile on this server, removed ones left out: `admin.access.admitAll`. */
  *accounts(): IterableIterator<DidKey> {
    for (const record of this.records.values()) if (record.profile) yield record.id;
  }

  /**
   * Best-effort online check: true only if a profile that `account` sent here revoked `device`,
   * whatever the account published or removed since. A blocked account's counts too.
   */
  isRevoked(account: DidKey, device: DidKey): boolean {
    const record = this.records.get(account);
    if (!record) return false;
    return (
      isDeviceRevoked({ revoked: record.keptRevoked }, device) ||
      (record.profile !== undefined && isDeviceRevoked(record.profile, device))
    );
  }
}
