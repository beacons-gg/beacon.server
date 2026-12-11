# App data

App data is an optional server capability. A game keeps private saves for each player on it, such as
a card collection or the progress of a story. This spec covers how the server stores saves and which
limits it holds them to. The wire, the signed header and the encryption are in beacon.core
`doc/spec/app-data.md`.

Checked against Beacon server 1.7.

## 1. Principles

- **The server can't read a save.** The player's device encrypts the body before it sends it. The
  server sees only the signed header. The header has the account, game, name, size and version.
- **The account in the signature owns the save.** Every request is a signed op envelope. The server
  takes the account from the signature and never from a field.
- **The server never picks a winner.** A write names the record it replaces in `ifHash`. A write that
  names another record is refused with what the server holds, and the client merges.
- **The player can always get out.** An operator's block and a closed membership stop new saves. They
  never stop the player from reading or deleting what is already there (§5).
- **Storage is bounded.** Limits apply to one save, one account and the whole server (§4). An idle
  save moves to cheaper storage and goes away after two years without use.

## 2. What the server stores

| Table                | Holds                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `app_data_saves`     | one row per account, game and save name: the signed header or the signed record of a deletion |
| `app_data_bodies`    | the encrypted bodies that are in the database                                                 |
| `app_data_readers`   | the signed list of linked devices that can open one game's saves                              |
| `app_data_deletions` | the signed request that last deleted everything an account had here                           |
| `app_data_garbage`   | the ids of bucket objects that no save uses                                                   |

Signed documents are stored with every field they arrived with, including fields this release doesn't
know. A signature covers the whole document, so a dropped field would break it.

A `check` reads `app_data_saves` and never the bodies. A game can therefore ask for versions often
without moving its saves around.

## 3. Hot and cold

Every save is in one of two tiers, and each reply names the tier in `tier`.

| Tier | Which saves                                                                    | Where the body is                          |
| ---- | ------------------------------------------------------------------------------ | ------------------------------------------ |
| Hot  | bodies of up to 128 KiB that are in use                                        | the database                               |
| Cold | larger bodies, saves idle for 30 days and saves the game marked with `archive` | the S3 bucket, or the database without one |

The server decides the tier. A game can only ask for cold storage with `use: "archive"`.

**A save goes cold** when a write makes it larger than 128 KiB or marks it `archive`. The hourly
background pass also moves a hot save that nobody read or wrote for 30 days.

**A save goes hot again** when a `fetch` reads a body of up to 128 KiB. The exceptions are an archived
save and a server whose hot saves are near their limit. A `put` of a small body is hot from the start.

**The hot limit.** `BEACON_APPDATA_HOT_LIMIT_BYTES` caps the hot saves of the whole server, for a host
that pays for database space. Above 90% of the limit the server moves the saves unused for longest to
the bucket until they are down to 80%. A write starts that, and so does the hourly pass. A small save
that doesn't fit goes straight to the bucket. A server without a bucket has nowhere to move saves to,
so a write over the limit is refused with `413 quotaExceeded`. Without the setting there is no limit.

### 3.1 The bucket

Cold bodies go to the media bucket (`BEACON_MEDIA_BACKEND=s3`) under `appdata/`, after the operator's
own `BEACON_MEDIA_S3_PREFIX`. The media capability itself can be off. An object is private to the
server: the server streams it to its owner, stores it with `Cache-Control: private, no-store` and
never redirects to `BEACON_MEDIA_CDN_URL`.

> **Warning:** a bucket that serves media to the public must not list its objects. Where the provider
> has rules per prefix, leave `appdata/` out of the public one. The bundled compose files do both. The
> bodies are encrypted and no player ever sees an object's id. Nothing outside the server needs either.

An object's id is random. A content hash would let one player's upload of another player's bytes share
an object, and deleting one copy would then delete both. Each save has an object of its own.

**Without a bucket every body stays in the database.** A server that keeps media in a folder
(`BEACON_MEDIA_BACKEND=fs`) stores no saves in it, because that folder may disappear with the
container. A game sees the same tiers and limits either way, except that an idle save stays hot.

A server that gets a bucket later moves its cold bodies there on the next background pass. Going back
from `s3` to `fs` leaves the cold bodies in the bucket. Reading them then fails until the bucket is
configured again.

**A missing object.** When a save's object is gone, the server removes the save so that the player's
device puts it back on its next sync. The bucket has to hold the objects of up to three other saves
first. Without them the bucket may be the wrong one, so the request fails with `500` and the save stays.
The server log then names the `BEACON_MEDIA_S3_*` settings to check.

### 3.2 Objects no save uses

A new object's id goes on the garbage list before the upload starts. The id comes off the list in the
same transaction that makes a save use the object, and the id of the object it replaces goes on. A
crash at any point leaves an object either in use or on the list.

The server deletes a replaced object right after the write. The background pass deletes whatever has
been on the list for an hour. Neither deletes anything while a backup or a restore runs, because the
backup's snapshot may still name the object. The background pass also skips a listed object that a save
uses.

## 4. Limits

| Limit                         | Default | Setting                                   | Refusal             |
| ----------------------------- | ------- | ----------------------------------------- | ------------------- |
| one save                      | 1 MiB   | `BEACON_APPDATA_MAX_BYTES`, at most 4 MiB | `413 tooLarge`      |
| one account over every game   | 4 MiB   | `BEACON_APPDATA_ACCOUNT_BYTES`            | `413 quotaExceeded` |
| saves for one game            | 4       | fixed                                     | `413 quotaExceeded` |
| saves of one account          | 64      | fixed                                     | `413 quotaExceeded` |
| reader lists of one account   | 64      | fixed                                     | `413 quotaExceeded` |
| hot saves of the whole server | none    | `BEACON_APPDATA_HOT_LIMIT_BYTES`          | see §3              |
| cold saves and media together | none    | `BEACON_MEDIA_LIMIT_BYTES`                | `413 quotaExceeded` |

A write that makes its save no larger passes the account's size limit. The same write passes the
server's limit too when the save stays in its tier. An account that is over a lowered limit can
therefore still save its progress.

**Write limits.** Each write counts against the save and against the account, at the tier it lands in:

| Tier | One save               | One account             |
| ---- | ---------------------- | ----------------------- |
| Hot  | 3 writes in 3 minutes  | 30 writes in 3 minutes  |
| Cold | 3 writes in 30 minutes | 12 writes in 30 minutes |

A cold write costs a bucket request or a large row, so cold writes are limited harder. Three at once
leaves room for a save when the player quits. Over the limit the server answers `429 rateLimited` with
`retryAfter` in the body and in the `Retry-After` header. A cold save that is too large to be hot also
gets `overHotBytes`, so the developer sees how much to trim. A deletion and a retry of the same write
count against no write limit, and neither does a write that the server fails to store.

**New accounts.** An account costs nothing to make. The first thing an account stores here therefore
counts against its IP address: 30 new accounts an hour
(`BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_MAX` per `BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_WINDOW_MS`).
Many players can share an address, so raise the limit for a server at one venue.

The IP budgets every route has apply too. `check` and `fetch` share the signed-read budget with
`/mailbox/fetch`, and the three writes share the general write budget.

## 5. Who may do what

| Request                   | Blocked account | Not a member | Game not admitted | Revoked device |
| ------------------------- | --------------- | ------------ | ----------------- | -------------- |
| `check` and `fetch`       | answered        | answered     | answered          | refused        |
| deleting one save, or all | answered        | answered     | answered          | refused        |
| storing a save            | refused         | refused      | refused           | refused        |
| storing a reader list     | refused         | refused      | refused           | refused        |

Storing a save or a reader list also needs the account's profile on this server. The profile is where
the server learns which devices the player revoked. Without one the server answers
`404 unknownProfile`, with `removed: true` when the player removed the profile.

A device that a profile revoked stays refused for good, also when a later profile leaves it out or the
player removes the profile.

A blocked account can still revoke a device. The server refuses the new profile with `403 denied` and
takes only its list of revoked devices, so a stolen phone can't read or delete the saves.

While the server is [locked read-only](../deploy.md#read-only-lock), every app data route answers
`503`. The background pass waits too. A write that was under way when the lock took hold is refused
as well, so a final backup misses no save that the server accepted.

Nothing here lets an operator list, read or delete one player's saves. `admin.status` reports only
totals ([admin API](admin-api.md) §3).

## 6. Deleting and expiry

**One save.** A signed deletion takes the save's row and its body goes. The record stays so that the
player's other devices and servers learn of the deletion. The server keeps 64 such records for one
account and drops the oldest first.

**Everything.** `appdata.delete` drops every save and every deletion record of the account, in every
game. The signed request itself stays, and a retry of it deletes nothing new. The reader lists stay
too, so that nobody can put an older list back.

**Expiry.** The server deletes what nobody checked, read or wrote for `BEACON_APPDATA_RETENTION_DAYS`
(default 730). A check counts as use and covers the saves it describes. The date moves at most once a
day, so a game that checks on every start costs one database write a day. A reply gives the date in
`expiresAt`. With 0 the server never deletes an idle save. Nothing expires while app data is off, since
no player could keep a save alive then.

Removing a profile deletes no saves. A player who deletes their account deletes the saves first.

## 7. Backup and restore

A [backup](../deploy.md#backup) carries the tables and copies each cold body to `saves/<aa>/<id>` in
the backup's folder. A second backup to the same folder uploads only new objects. Once the new manifest
is written, the job removes the files that the manifest no longer names.

A restore checks every body against the hash in its save and then:

- uploads the cold bodies to the new server's bucket under new ids, when it has one;
- loads them into the database, when it has none;
- drops a save whose body the backup lost. The player's device still has the save and puts it back on
  its next sync.

The new ids keep two servers apart that share a bucket: neither deletes an object the other one uses. A
second restore to the same server keeps the objects of the saves that didn't change, and a retry after a
failed restore copies only what is missing. The old server's
objects stay in the bucket and no server deletes them. Give the new server a `BEACON_MEDIA_S3_PREFIX`
of its own, so that you can delete the old prefix once the old server is gone.

Cold bodies count toward `BEACON_MEDIA_LIMIT_BYTES` on the new server. Hot bodies are in the database
dump as hex, so they count twice their size toward `BEACON_RESTORE_DATABASE_LIMIT_BYTES`.

## 8. Settings

| Setting                                           | Default           | Meaning                                                     |
| ------------------------------------------------- | ----------------- | ----------------------------------------------------------- |
| `BEACON_APPDATA`                                  | `off`             | turns app data on                                           |
| `BEACON_APPDATA_MAX_BYTES`                        | `1048576` (1 MiB) | the largest save, at most 4194304                           |
| `BEACON_APPDATA_ACCOUNT_BYTES`                    | `4194304` (4 MiB) | the total for one account                                   |
| `BEACON_APPDATA_RETENTION_DAYS`                   | `730`             | days an unused save is kept, where 0 keeps it for good      |
| `BEACON_APPDATA_HOT_LIMIT_BYTES`                  | none              | the limit for hot saves in the database, set at deploy time |
| `BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_MAX`       | `30`              | new accounts per IP address per window                      |
| `BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_WINDOW_MS` | `3600000`         | the window for new accounts                                 |

A self-hosted server needs only the first one. The signed descriptor then advertises `appdata`, and
players can pick the server for their saves. The [runtime settings](runtime-settings.md) spec says
which of these an operator can change without a redeploy.
