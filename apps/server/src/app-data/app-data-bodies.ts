import { randomBytes } from "node:crypto";
import { addAbortSignal } from "node:stream";
import type { ServerConfig } from "../config";
import { type MediaBlobStore, S3MediaBlobStore, s3Options } from "../media/media-blob";
import type { AppDataRecord, AppDataStore } from "../stores/app-data-store";

/** DI token for the bucket cold saves go to: a {@link MediaBlobStore}, or null without one. */
export const APP_DATA_BUCKET = "BEACON_APP_DATA_BUCKET";

/**
 * Where app data sits in the bucket, under the operator's own prefix. A backup never writes to a
 * folder of this name, since it removes files there (`APP_DATA_FILES`).
 */
const APP_DATA_PREFIX = "appdata/";

/** What an object is stored as: bytes nobody but the player's devices can read. */
export const APP_DATA_BODY_TYPE = "application/octet-stream";

/** How long one request to the bucket may take. A save is 4 MiB at most. */
const BUCKET_TIMEOUT_MS = 30_000;

/** How long an object may stay unused before {@link AppDataBodies.sweep} deletes it. */
const GARBAGE_AGE_MS = 60 * 60_000;

/** How many objects one query of the list returns. */
const GARBAGE_BATCH = 100;

/** How many other saves' objects have to be there before a missing one counts as gone. */
const PROBES = 3;

/**
 * The bucket for cold saves: the media bucket, under a prefix of its own. Null when media is kept in
 * a folder. An operator may have no volume mounted for that folder, and saves written there would
 * disappear with the container, so the database holds them instead.
 *
 * No CDN, and nothing is cached on the way: a save changes hands only between this server and its
 * owner's devices.
 */
export function createAppDataBucket(config: ServerConfig): MediaBlobStore | null {
  if (config.mediaBackend !== "s3") return null;
  const options = s3Options(config);
  return new S3MediaBlobStore({
    ...options,
    prefix: `${options.prefix}${APP_DATA_PREFIX}`,
    cacheControl: "private, no-store",
  });
}

/**
 * A new object's id. Random, and in the shape of a content hash, which is what the blob stores take.
 *
 * Never the content hash itself. Anyone who saw another player's encrypted save could upload the
 * same bytes as their own, and deleting that copy would then delete the first player's object.
 */
export const newObject = (): string => randomBytes(32).toString("base64url");

/**
 * The encrypted bodies: in the database, or in the bucket when the server has one. Every object in
 * the bucket is used by exactly one save, or is on the store's list of unused ones.
 */
export class AppDataBodies {
  constructor(
    private readonly store: AppDataStore,
    private readonly bucket: MediaBlobStore | null,
    private readonly opts: {
      now: () => number;
      /** Whether a backup or a restore is copying files: what it read may name objects unused since. */
      filesInUse: () => boolean;
    },
  ) {}

  /** Whether there is a bucket to put cold saves in. */
  get hasBucket(): boolean {
    return this.bucket !== null;
  }

  /**
   * A save's body. Undefined only when it is certain that nothing holds it, such as after someone
   * deleted the object. Any failure to find out rejects, so a bad moment of the bucket never reads as
   * a save that is gone.
   */
  async read(record: AppDataRecord): Promise<Buffer | undefined> {
    if (record.object === null) return this.store.body(record);
    if (this.bucket === null) {
      throw new Error(
        "a save's body is in a bucket this server is not configured for (BEACON_MEDIA_BACKEND)",
      );
    }
    const signal = AbortSignal.timeout(BUCKET_TIMEOUT_MS);
    const stream = await this.bucket.read(record.object, signal);
    if (stream === undefined) {
      if (await this.holdsOthers(this.bucket, record.object, signal)) return undefined;
      throw new Error(
        "the bucket does not have the body of a save, and it may be the wrong bucket: " +
          "check the BEACON_MEDIA_S3_* settings",
      );
    }
    const chunks: Buffer[] = [];
    for await (const chunk of addAbortSignal(signal, stream)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /**
   * Whether the bucket has the bodies of other saves. With a wrong bucket or prefix in the settings
   * it has none, or only those written since, and a missing object then says nothing about the save.
   */
  private async holdsOthers(
    bucket: MediaBlobStore,
    missing: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const others = await this.store.objectsAfter(missing, PROBES);
    for (const object of others) {
      const stream = await bucket.read(object, signal);
      if (stream === undefined) return false;
      stream.destroy();
    }
    return others.length > 0;
  }

  /**
   * Write a body to a new object and return its id. The id is on the list of unused objects until a
   * save takes it, so an upload that fails or is never used is cleaned up.
   */
  async upload(body: Buffer): Promise<string> {
    if (this.bucket === null) throw new Error("this server has no bucket for app data");
    const object = newObject();
    await this.store.reserve(object, new Date(this.opts.now()).toISOString());
    await this.bucket.put(object, body, APP_DATA_BODY_TYPE, AbortSignal.timeout(BUCKET_TIMEOUT_MS));
    return object;
  }

  /**
   * Delete objects no save uses any more. While a backup or a restore runs they stay for
   * {@link sweep} to delete later.
   */
  async discard(objects: readonly string[]): Promise<void> {
    if (this.bucket === null) return;
    for (const object of objects) {
      // Asked for each one, since a run can start while a long list is being deleted.
      if (this.opts.filesInUse()) return;
      await this.bucket.delete(object, AbortSignal.timeout(BUCKET_TIMEOUT_MS));
      await this.store.forget(object);
    }
  }

  /** Delete every object that has been unused for an hour, unless `paused` says to stop. */
  async sweep(paused: () => boolean): Promise<void> {
    if (this.bucket === null) return;
    // An id is listed before its upload starts, so a young entry can be an upload still going on.
    const before = new Date(this.opts.now() - GARBAGE_AGE_MS).toISOString();
    for (;;) {
      if (paused() || this.opts.filesInUse()) return;
      const objects = await this.store.garbage(GARBAGE_BATCH, before);
      if (objects.length === 0) return;
      await this.discard(objects);
    }
  }

  async close(): Promise<void> {
    await this.bucket?.close?.();
  }
}
