-- 0031_news (postgres): the server's news feed, the posts an operator publishes for games, feed
-- readers and the home page (`doc/spec/admin-api.md` §7).
--
-- One row per post, kept after its `until` passes so the console can still list and edit it. The
-- feed leaves out an expired post when it is read. Text columns are byte-ordered, as
-- 0023_byte_order makes every other one.
CREATE TABLE IF NOT EXISTS news_posts (
  id           TEXT COLLATE "C" PRIMARY KEY,  -- the post's ULID
  title        TEXT COLLATE "C" NOT NULL,
  summary      TEXT COLLATE "C" NOT NULL,     -- one line for a notification
  body         TEXT COLLATE "C" NOT NULL,     -- Markdown in the news subset
  kind         TEXT COLLATE "C" NOT NULL,     -- news, event, maintenance, shutdown or rules
  pinned       BOOLEAN NOT NULL,
  until        TEXT COLLATE "C",              -- ISO-8601 UTC, when the post leaves the feed
  games        TEXT COLLATE "C",              -- JSON string[] of game slugs; null is every game
  published_at TEXT COLLATE "C" NOT NULL,     -- ISO-8601 UTC
  updated_at   TEXT COLLATE "C" NOT NULL,     -- ISO-8601 UTC
  updated_by   TEXT COLLATE "C" NOT NULL      -- the admin DID that last wrote the post
);
