import type {
  AppDataHeader,
  AppDataReaders,
  AppDataTier,
  DidKey,
  OpEnvelope,
} from "@beaconsgg/protocol-types";

/** What names one save: the player's account, the game and the name the game gave it. */
export interface AppDataKey {
  account: DidKey;
  game: string;
  name: string;
}

/** What a server holds under a save's name: a save, or the signed record that it was deleted. */
export interface AppDataRecord extends AppDataKey {
  /** As the writer signed it. */
  header: AppDataHeader;
  /** `appDataRecordHash` of the header: what the next write names in `ifHash`. */
  recordHash: string;
  /** The sha256 of the body, or null on a deletion. */
  hash: string | null;
  /** Bytes of the body, 0 on a deletion. */
  size: number;
  tier: AppDataTier;
  /** The game asked for cold storage at any size. */
  archive: boolean;
  /** The body's id in the bucket, or null when the database holds the body. */
  object: string | null;
  /** ISO-8601 UTC, the last check, read or write, to the day. Expiry counts from here. */
  activeAt: string;
  /** ISO-8601 UTC, the last read or write, to the day. A hot save goes cold counting from here. */
  usedAt: string;
}

/** A save without its header, for work that only moves saves around. */
export type AppDataSaveRow = Omit<AppDataRecord, "header">;

/** A game's reader list as this server holds it. */
export interface StoredReaders {
  list: AppDataReaders;
  activeAt: string;
}

/** The request that last deleted everything an account had here. */
export interface StoredDeleteAll {
  env: OpEnvelope;
  activeAt: string;
}

/** Everything this server holds for one account in one game, and what the account deleted. */
export interface AppDataGame {
  /** The saves and the deletion records, by name in byte order. */
  records: AppDataRecord[];
  readers?: StoredReaders;
  deletedAll?: StoredDeleteAll;
}

/** What one account holds over every game. */
export interface AppDataUsage {
  saves: number;
  bytes: number;
  readerLists: number;
  /** Whether this server holds anything for the account, a deletion record included. */
  known: boolean;
}

/** The saves on this server and their bytes, deletion records left out. */
export interface AppDataTotals {
  saves: number;
  hotBytes: number;
  coldBytes: number;
}

/** Where a move puts a save. */
export interface AppDataPlace {
  tier: AppDataTier;
  /** The body's new id in the bucket, or null to keep the body in the database. */
  object: string | null;
}

/**
 * Durable persistence for app data (beacon.core `doc/spec/app-data.md`). `PgAppDataStore`
 * implements it, and the service suites run on an in-memory fake (`__tests__/memory-stores.ts`)
 * held to the same parity suite.
 *
 * The store keeps a list of the objects in the bucket that no save uses, and every method keeps the
 * list right in the same transaction as its rows. The caller owns the bucket:
 * {@link reserve} an id, write the object, and then {@link put} or {@link move} the save onto it.
 */
export interface AppDataStore {
  /** The records of one account in one game, with its reader list and last deletion of everything. */
  read(account: DidKey, game: string): Promise<AppDataGame>;
  usage(account: DidKey): Promise<AppDataUsage>;
  /** The body the database holds, or undefined when it holds none. */
  body(key: AppDataKey): Promise<Buffer | undefined>;
  /**
   * Store a record in place of what its name held. `body` is null for a deletion and for a body in
   * the bucket. Of the account's deletion records only the newest `keepDeletions` stay.
   */
  put(record: AppDataRecord, body: Buffer | null, keepDeletions: number): Promise<void>;
  /**
   * Move a save as it was read to `to`. `body` is null when the bucket holds it. False, and nothing
   * changes, when the save was written, moved or deleted since.
   */
  move(from: AppDataSaveRow, to: AppDataPlace, body: Buffer | null, now: string): Promise<boolean>;
  /** Remove a save as it was read. False when it was written, moved or deleted since. */
  remove(record: AppDataRecord, now: string): Promise<boolean>;
  /**
   * Delete every save and deletion record of the account and keep `stored` in their place. The
   * reader lists stay. Returns how many saves there were and the objects they used.
   */
  deleteAll(
    account: DidKey,
    stored: StoredDeleteAll,
  ): Promise<{ saves: number; objects: string[] }>;
  putReaders(account: DidKey, game: string, readers: StoredReaders): Promise<void>;
  /** Move the account's dates in one game up to `now`. `used` counts as a read of the saves too. */
  touch(
    account: DidKey,
    game: string,
    now: string,
    opts: { names?: readonly string[]; used?: boolean },
  ): Promise<void>;
  totals(): Promise<AppDataTotals>;
  /** The bytes of the saves in one tier: {@link totals} for a limit, which is checked often. */
  tierBytes(tier: AppDataTier): Promise<number>;
  /** The hot saves nobody used for longest, only those unused since `before` when it is given. */
  idle(limit: number, before?: string): Promise<AppDataSaveRow[]>;
  /** Cold saves whose body is in the database: what a server that gained a bucket still has to move. */
  unplaced(limit: number): Promise<AppDataSaveRow[]>;
  /** Drop whatever nobody touched since `before`, up to `limit` saves. Returns how many went. */
  expire(before: string, limit: number, now: string): Promise<number>;

  /** List an id before its object is written. */
  reserve(object: string, now: string): Promise<void>;
  /**
   * Up to `limit` other objects that saves use: those after `object` in byte order, and then from the
   * start. Ids are random, so each object gets a sample of its own.
   */
  objectsAfter(object: string, limit: number): Promise<string[]>;
  /**
   * Listed objects, the oldest first, only those listed before `before` when it is given. One that a
   * save uses is never returned.
   */
  garbage(limit: number, before?: string): Promise<string[]>;
  /** Take an id off the list once its object is gone. */
  forget(object: string): Promise<void>;
}
