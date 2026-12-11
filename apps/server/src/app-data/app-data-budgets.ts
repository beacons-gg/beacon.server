import type { AppDataTier } from "@beaconsgg/protocol-types";
import { DidRateLimiter, envLimiter } from "../common/did-rate-limit";
import type { AppDataKey } from "../stores/app-data-store";

const MINUTE_MS = 60_000;

/** The write limits of one tier: for each save, and for the account over every save. */
interface TierBudget {
  save: DidRateLimiter;
  account: DidRateLimiter;
}

/**
 * How often saves may be written (`doc/spec/app-data.md` §4). A cold save is large or goes to the
 * bucket, where each write costs the operator money, so it has the lower limit. Both limits allow a
 * burst of three, which leaves room for a save when the player quits the game.
 *
 * In-process and per-instance by design (one server process per database), like every other limiter
 * here.
 */
export class AppDataBudgets {
  private readonly tiers: Record<AppDataTier, TierBudget> = {
    hot: {
      save: new DidRateLimiter({ windowMs: 3 * MINUTE_MS, max: 3 }),
      account: new DidRateLimiter({ windowMs: 3 * MINUTE_MS, max: 30 }),
    },
    cold: {
      save: new DidRateLimiter({ windowMs: 30 * MINUTE_MS, max: 3 }),
      account: new DidRateLimiter({ windowMs: 30 * MINUTE_MS, max: 12 }),
    },
  };

  /**
   * New accounts for each client address. An account costs nothing to make, so without this one
   * address could fill the server a new account at a time.
   *
   * `BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT_MAX` per `..._WINDOW_MS` (30 an hour).
   */
  private readonly newAccounts = envLimiter(
    "BEACON_APPDATA_NEW_ACCOUNT_RATE_LIMIT",
    30,
    60 * MINUTE_MS,
  );

  /** When the save can be written again at `tier`, in milliseconds, or undefined when it can now. */
  blockedUntil(key: AppDataKey, tier: AppDataTier, now: number): number | undefined {
    const { save, account } = this.tiers[tier];
    const until = [
      save.blockedUntil(saveKey(key), now),
      account.blockedUntil(key.account, now),
    ].filter((t) => t !== undefined);
    return until.length > 0 ? Math.max(...until) : undefined;
  }

  /** Count one write of the save at `tier`. Ask {@link blockedUntil} first. */
  countWrite(key: AppDataKey, tier: AppDataTier, now: number): void {
    const { save, account } = this.tiers[tier];
    save.check(saveKey(key), now);
    account.check(key.account, now);
  }

  /** When `client` can bring a new account again, or undefined when it can now. */
  newAccountBlockedUntil(client: string, now: number): number | undefined {
    return this.newAccounts.blockedUntil(client, now);
  }

  /** Count one new account from `client`. Ask {@link newAccountBlockedUntil} first. */
  countNewAccount(client: string, now: number): void {
    this.newAccounts.check(client, now);
  }
}

const saveKey = ({ account, game, name }: AppDataKey): string => `${account} ${game} ${name}`;
