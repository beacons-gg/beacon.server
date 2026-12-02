import type { AdminReportsFetchResult, AdminReportsResolveResult } from "@beaconsgg/protocol-types";
import { Body, Controller, Logger, Post, UseGuards } from "@nestjs/common";
import { AdminGate } from "../common/admin-gate";
import { auditLine } from "../common/audit";
import { parseParams } from "../common/capability-http";
import { NonceService } from "../common/nonce.service";
import { WriteRateLimitGuard } from "../common/rate-limit.guard";
import { SIGNED_ROUTES } from "../common/signed-routes";
import { ReportsService } from "./reports.service";

/**
 * The admin side of reports (`doc/spec/admin-api.md` §8): read the queue, and resolve every open
 * report on a target at once. Both routes are behind the shared {@link AdminGate}, and a resolve
 * logs one audit line in the admin surface's format.
 */
@Controller()
export class ReportsAdminController {
  private readonly logger = new Logger("Admin");

  constructor(
    private readonly gate: AdminGate,
    private readonly reports: ReportsService,
    private readonly nonce: NonceService,
  ) {}

  /** Signed read: one page of reports with their snapshots, the latest filed first. */
  @Post("admin/reports/fetch")
  async fetch(@Body() body: unknown): Promise<AdminReportsFetchResult> {
    const params = await this.gate.signedRead(body, SIGNED_ROUTES["admin/reports/fetch"]);
    return this.reports.fetch(params);
  }

  /**
   * Close every open report on a target as `actioned` or `dismissed`, and answer how many. The run
   * is nonce-idempotent, and its audit line is written inside it, so a replayed envelope changes
   * and logs nothing a second time. The line names the target by the key it is matched on (a room
   * by its `unique`), then the outcome, the action and the count, with the admin's note as reason.
   */
  @Post("admin/reports/resolve")
  @UseGuards(WriteRateLimitGuard)
  async resolve(@Body() body: unknown): Promise<AdminReportsResolveResult> {
    const route = SIGNED_ROUTES["admin/reports/resolve"];
    const signed = this.gate.verify(body, route.op);
    const params = parseParams(route.params, signed.env.params);
    const { resolved } = await this.nonce.idempotentResult(signed, async () => {
      const n = await this.reports.resolve(params, signed.actor, new Date().toISOString());
      this.logger.log(
        auditLine(
          route.op,
          signed.actor,
          this.reports.targetKey(params.target),
          [
            `outcome=${params.outcome}`,
            `action=${params.action ?? "none"}`,
            `resolved=${String(n)}`,
          ],
          params.note,
        ),
      );
      return { resolved: n };
    });
    return { ok: true, resolved };
  }
}
