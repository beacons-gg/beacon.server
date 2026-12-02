-- 0033_profile_removal (postgres): a player's signed removal leaves a record in place of the profile
-- (beacon.core `doc/spec/identity.md` §6.3).
--
-- A removed row's `doc` holds only the account, the high-water version and the kept revocations,
-- with no `proof`, which no accepted profile lacks. `kept_revoked` holds the devices removed
-- profiles revoked: a later profile can't carry that list forward, so the server keeps refusing
-- those devices on its own.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS kept_revoked JSONB NOT NULL DEFAULT '[]'::jsonb;
