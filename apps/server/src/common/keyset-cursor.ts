import { badRequest } from "./capability-http";

/** The kind of each value in a keyset cursor's tuple. */
type CursorKind = "string" | "number";
/** The tuple a list of {@link CursorKind}s decodes to. */
type CursorTuple<K extends readonly CursorKind[]> = {
  -readonly [I in keyof K]: K[I] extends "number" ? number : string;
};

/**
 * A keyset cursor as one opaque base64url token: the JSON of the values of the last row on a page,
 * in the order the list sorts by. The wire never sees the shape, and only the server that issued a
 * cursor reads it. The media list and the report lists both page with it.
 */
export function encodeCursor(values: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

/**
 * A token from {@link encodeCursor} back to its values, checked against `kinds`, or `undefined`
 * when the token isn't one this server issued in that shape.
 */
export function decodeCursor<const K extends readonly CursorKind[]>(
  token: string,
  kinds: K,
): CursorTuple<K> | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === kinds.length &&
      kinds.every((kind, i) => typeof parsed[i] === kind)
    ) {
      return parsed as CursorTuple<K>;
    }
  } catch {
    // Malformed base64 or JSON: not a cursor.
  }
  return undefined;
}

/**
 * {@link decodeCursor} for a route's optional `cursor` param: `undefined` when there is none, and
 * `400 invalid` for one this server didn't issue in that shape.
 */
export function cursorParam<const K extends readonly CursorKind[]>(
  token: string | undefined,
  kinds: K,
): CursorTuple<K> | undefined {
  if (token === undefined) return undefined;
  return decodeCursor(token, kinds) ?? badRequest("invalid cursor");
}
