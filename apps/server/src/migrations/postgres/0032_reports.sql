-- 0032_reports (postgres): the reports players file about a player, room, item, media file or
-- scout, and how an operator resolved them (`doc/spec/admin-api.md` §8).
--
-- One row per report. A reporter has at most one open report per target: filing again updates that
-- row, and the partial unique index below holds the rule. `target_key` is the canonical JSON of the
-- target with a room named by its `unique` part alone, so a target stays the same target if the
-- server's host changes. A resolved report is deleted after `BEACON_REPORT_RETENTION`, and an open
-- one is kept. Text columns are byte-ordered, as 0023_byte_order makes every other one.
CREATE TABLE IF NOT EXISTS reports (
  id              TEXT COLLATE "C" PRIMARY KEY,  -- the report's ULID
  reporter        TEXT COLLATE "C" NOT NULL,     -- the account did:key that filed it
  game            TEXT COLLATE "C",              -- the slug the latest filing's envelope named
  target_key      TEXT COLLATE "C" NOT NULL,     -- canonical JSON of the target, a room as unique
  target_owner    TEXT COLLATE "C",              -- a scout target's owner DID, for the player cascade
  reason          TEXT COLLATE "C" NOT NULL,
  note            TEXT COLLATE "C",              -- the player's note
  snapshot        TEXT COLLATE "C" NOT NULL,     -- JSON object: the target at the first filing,
                                                 -- which a refiling keeps
  state           TEXT COLLATE "C" NOT NULL CHECK (state IN ('open', 'actioned', 'dismissed')),
  filed_at        TEXT COLLATE "C" NOT NULL,     -- ISO-8601 UTC, the latest filing
  resolved_at     TEXT COLLATE "C",              -- ISO-8601 UTC
  resolved_by     TEXT COLLATE "C",              -- the admin DID that resolved it
  resolved_action TEXT COLLATE "C",              -- none, roomRemoved, mediaRemoved or playerBlocked
  resolved_note   TEXT COLLATE "C",              -- the admin's private note
  CHECK ((state = 'open') = (resolved_at IS NULL))
);

-- One open report per reporter and target, and the row a second filing updates. Its predicate
-- also serves the counts of open reports a filing checks its caps against.
CREATE UNIQUE INDEX IF NOT EXISTS reports_open_by_reporter
  ON reports (reporter, target_key) WHERE state = 'open';
-- One target's reports in any state, the latest filed first: the admin's case read, the resolve
-- and the per-target cap on open reports.
CREATE INDEX IF NOT EXISTS reports_by_target ON reports (target_key, filed_at, id);
-- A player's own reports, the latest filed first.
CREATE INDEX IF NOT EXISTS reports_by_reporter ON reports (reporter, filed_at, id);
-- The admin queue, the latest filed first.
CREATE INDEX IF NOT EXISTS reports_by_filed ON reports (filed_at, id);
-- The retention sweep.
CREATE INDEX IF NOT EXISTS reports_resolved ON reports (resolved_at) WHERE state <> 'open';
