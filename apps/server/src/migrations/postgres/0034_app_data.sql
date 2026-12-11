-- 0034_app_data (postgres): players' private game saves (beacon.core `doc/spec/app-data.md`).
--
-- The server reads a save's signed header and never its encrypted body. `app_data_saves` has one
-- row per account, game and save name: the header of a save, or the signed record that the save was
-- deleted, which has no `hash`. A version check reads that table alone. Text columns are
-- byte-ordered, as 0023_byte_order makes every other one. Nothing references another table by
-- foreign key, because a restore loads each table on its own.
CREATE TABLE IF NOT EXISTS app_data_saves (
  account     TEXT COLLATE "C" NOT NULL,  -- the player's account did:key
  game        TEXT COLLATE "C" NOT NULL,
  name        TEXT COLLATE "C" NOT NULL,  -- the name the game gave the save
  header      TEXT COLLATE "C" NOT NULL,  -- JSON: the signed header, every field as it was received
  record_hash TEXT COLLATE "C" NOT NULL,  -- sha256 of the header, which a write names in `ifHash`
  hash        TEXT COLLATE "C",           -- sha256 of the body; null on a deletion
  size        INTEGER NOT NULL,           -- bytes of the body; 0 on a deletion
  tier        TEXT COLLATE "C" NOT NULL CHECK (tier IN ('hot', 'cold')),
  archive     BOOLEAN NOT NULL,           -- the game asked for cold storage at any size
  object      TEXT COLLATE "C",           -- the body's id in the bucket; null when the body is in
                                          -- app_data_bodies
  active_at   TEXT COLLATE "C" NOT NULL,  -- ISO-8601 UTC, the last check, read or write (to the day)
  used_at     TEXT COLLATE "C" NOT NULL,  -- ISO-8601 UTC, the last read or write (to the day)
  PRIMARY KEY (account, game, name)
);
-- The bytes in each tier, and the hot saves nobody used for longest.
CREATE INDEX IF NOT EXISTS app_data_saves_tier
  ON app_data_saves (tier, used_at) INCLUDE (size) WHERE hash IS NOT NULL;
-- The cold saves a server with a bucket still has to move there. Empty once it has.
CREATE INDEX IF NOT EXISTS app_data_saves_unplaced
  ON app_data_saves (used_at) WHERE tier = 'cold' AND hash IS NOT NULL AND object IS NULL;
-- The expiry job.
CREATE INDEX IF NOT EXISTS app_data_saves_active ON app_data_saves (active_at);
-- Which save uses an object.
CREATE INDEX IF NOT EXISTS app_data_saves_object
  ON app_data_saves (object) WHERE object IS NOT NULL;

-- The bodies the database holds: every hot save, and every cold one on a server with no bucket.
-- They have a table of their own so that a backup's rows can be read without reading the bodies.
CREATE TABLE IF NOT EXISTS app_data_bodies (
  account TEXT COLLATE "C" NOT NULL,
  game    TEXT COLLATE "C" NOT NULL,
  name    TEXT COLLATE "C" NOT NULL,
  body    BYTEA NOT NULL,
  PRIMARY KEY (account, game, name)
);
-- A body is encrypted, so Postgres would only waste time on compressing it.
ALTER TABLE app_data_bodies ALTER COLUMN body SET STORAGE EXTERNAL;

-- The linked devices that can open one game's saves: one signed list per account and game.
CREATE TABLE IF NOT EXISTS app_data_readers (
  account   TEXT COLLATE "C" NOT NULL,
  game      TEXT COLLATE "C" NOT NULL,
  list      TEXT COLLATE "C" NOT NULL,    -- JSON: the signed list, every field as it was received
  active_at TEXT COLLATE "C" NOT NULL,    -- ISO-8601 UTC, as on a save
  PRIMARY KEY (account, game)
);
CREATE INDEX IF NOT EXISTS app_data_readers_active ON app_data_readers (active_at);

-- The signed request that last deleted everything an account had here.
CREATE TABLE IF NOT EXISTS app_data_deletions (
  account   TEXT COLLATE "C" PRIMARY KEY,
  envelope  TEXT COLLATE "C" NOT NULL,    -- JSON: the signed `appdata.delete` envelope
  active_at TEXT COLLATE "C" NOT NULL     -- ISO-8601 UTC, as on a save
);
CREATE INDEX IF NOT EXISTS app_data_deletions_active ON app_data_deletions (active_at);

-- The objects in the bucket that no save uses. An id is listed before its object is written and
-- comes off the list when a save takes the object, so a crash never leaves one behind unseen.
CREATE TABLE IF NOT EXISTS app_data_garbage (
  object    TEXT COLLATE "C" PRIMARY KEY,
  listed_at TEXT COLLATE "C" NOT NULL,    -- ISO-8601 UTC
  hash      TEXT COLLATE "C"              -- sha256 of the body, when a restore listed the object:
                                          -- the next restore uses it again after a failed one
);
CREATE INDEX IF NOT EXISTS app_data_garbage_listed ON app_data_garbage (listed_at);
