import type { AppDataStore } from "../stores/app-data-store";
import type { MediaStore } from "../stores/media-store";

/** How much more the server may store, for the services that write files. */
export interface StorageRoom {
  /** The bytes left, or `Infinity` when there is no limit. Below 0 when a limit was lowered. */
  room(): Promise<number>;
}

/**
 * The limit that media and cold app data share (`BEACON_MEDIA_LIMIT_BYTES`). A hoster pays for both
 * as files, whichever service wrote them.
 *
 * Read from the stores each time rather than counted here, so a removal frees room at once and two
 * processes on one database agree; the scans stay small because the limit itself bounds both tables.
 * Not atomic: writes checked at the same moment may all pass, so the limit can be passed by what is
 * in flight at once. A hoster's allowance tolerates that; a hard ceiling would need a lock per write.
 */
export class StorageLimit implements StorageRoom {
  constructor(
    private readonly limitBytes: number | undefined,
    private readonly media: Pick<MediaStore, "stats">,
    private readonly appData: Pick<AppDataStore, "tierBytes">,
  ) {}

  async room(): Promise<number> {
    if (this.limitBytes === undefined) return Infinity;
    const [media, cold] = await Promise.all([this.media.stats(), this.appData.tierBytes("cold")]);
    return this.limitBytes - media.bytes - cold;
  }
}
