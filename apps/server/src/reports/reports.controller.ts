import type { ReportsFileResult, ReportsMineResult } from "@beaconsgg/protocol-types";
import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { parseParams, signedReadParams } from "../common/capability-http";
import { DidBudgets } from "../common/did-budgets";
import { NonceService } from "../common/nonce.service";
import { WriteRateLimitGuard } from "../common/rate-limit.guard";
import { SignedReadRateLimitGuard } from "../common/read-rate-limit.guard";
import { SignedRequestGate } from "../common/signed-request-gate";
import { SIGNED_ROUTES } from "../common/signed-routes";
import { ReportsService } from "./reports.service";

/**
 * The player side of reports (`doc/spec/admin-api.md` §8): file a report, and read your own.
 *
 * Both are signed, so a report is the verified account's and nobody reads another's reports. A
 * blocked account or a revoked device is refused by the bracket like everywhere else.
 *
 * **Reports are exempt from the members gate.** Both routes call {@link SignedRequestGate.verify},
 * never `verifyWrite`, so a player who isn't a member of a `request` or `private` server can still
 * report the harassment they meet there. Neither is gated on the game either: a report is a message
 * to the operator, not content written into a game, and the game the envelope names is recorded
 * when there is one.
 */
@Controller()
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly gate: SignedRequestGate,
    private readonly nonce: NonceService,
    private readonly budgets: DidBudgets,
  ) {}

  /**
   * File a report. Idempotent by envelope nonce, and billed once against the account's report
   * budget, which is its own so that a flood of reports can't spend the player's other writes. A
   * refused filing spends nothing.
   */
  @Post("reports")
  @UseGuards(WriteRateLimitGuard)
  async file(@Body() body: unknown): Promise<ReportsFileResult> {
    const route = SIGNED_ROUTES.reports;
    const signed = this.gate.verify(body, route.op);
    const params = parseParams(route.params, signed.env.params);
    // The memo is the report's id, so a retry after a lost reply answers the same report and is
    // not billed again. A refusal inside the bracket records nothing, so a corrected retry may run.
    const { id } = await this.nonce.idempotentResult(signed, async () => ({
      id: await this.reports.file(signed.actor, signed.env.game, params, Date.now(), () =>
        this.budgets.allowReportWrite(signed.actor),
      ),
    }));
    return { ok: true, id };
  }

  /** Signed read: one page of the verified player's own reports, the latest filed first. */
  @Post("reports/mine")
  @UseGuards(SignedReadRateLimitGuard)
  async mine(@Body() body: unknown): Promise<ReportsMineResult> {
    const route = SIGNED_ROUTES["reports/mine"];
    const signed = this.gate.verify(body, route.op);
    const params = await signedReadParams(this.nonce, signed, route.params);
    return this.reports.mine(signed.actor, params);
  }
}
