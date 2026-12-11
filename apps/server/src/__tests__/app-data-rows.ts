import { sha256Base64url } from "@beaconsgg/identity";
import type { AppDataHeader, DidKey } from "@beaconsgg/protocol-types";
import type { AppDataRecord } from "../stores/app-data-store";

/** A cold save's object id, in the one shape a backup may name. */
export const objectId = (name: string): string => name.padEnd(43, "x");

/**
 * A save as the service stores one, for the suites that only move rows and bodies around. Nothing
 * there reads the header. With `object` the save is a cold one whose body is in the bucket.
 */
export function saveRecord(
  account: DidKey,
  name: string,
  body: Buffer,
  object: string | null = null,
): AppDataRecord {
  const at = "2026-11-08T00:00:00.000Z";
  return {
    account,
    game: "cards",
    name,
    header: { name } as unknown as AppDataHeader,
    recordHash: `record-${name}`,
    hash: sha256Base64url(body),
    size: body.length,
    tier: object === null ? "hot" : "cold",
    archive: false,
    object,
    activeAt: at,
    usedAt: at,
  };
}
