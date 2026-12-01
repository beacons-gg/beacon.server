import type { AdminNewsFetchResult, AdminNewsPostResult, DidKey } from "@beaconsgg/protocol-types";
import { Body, Controller, Logger, Post, UseGuards } from "@nestjs/common";
import { AdminGate } from "../common/admin-gate";
import { auditLine, removedDetail } from "../common/audit";
import { badRequest, parseParams } from "../common/capability-http";
import { NonceService } from "../common/nonce.service";
import { WriteRateLimitGuard } from "../common/rate-limit.guard";
import { type ParsedOp, SIGNED_ROUTES } from "../common/signed-routes";
import { NewsService } from "./news.service";

/**
 * The admin side of the news feed (`doc/spec/admin-api.md` §7): publish, update, remove and list
 * the posts. Every route is behind the shared {@link AdminGate}, and each write logs one audit line
 * in the admin surface's format, naming the post.
 */
@Controller()
export class NewsAdminController {
  private readonly logger = new Logger("Admin");

  constructor(
    private readonly gate: AdminGate,
    private readonly news: NewsService,
    private readonly nonce: NonceService,
  ) {}

  /** Signed read: every post, expired ones included, newest first. */
  @Post("admin/news/fetch")
  async fetch(@Body() body: unknown): Promise<AdminNewsFetchResult> {
    await this.gate.signedRead(body, SIGNED_ROUTES["admin/news/fetch"]);
    return { ok: true, posts: this.news.all() };
  }

  /**
   * Publish a new post at once. The post's id is the envelope's nonce, a ULID, so a retry of the
   * envelope answers the same post even when the first run's answer was never remembered.
   */
  @Post("admin/news/post")
  @UseGuards(WriteRateLimitGuard)
  async post(@Body() body: unknown): Promise<AdminNewsPostResult> {
    const post = await this.write(
      body,
      SIGNED_ROUTES["admin/news/post"],
      (p, actor, now, nonce) => this.news.post(nonce, p, actor, now),
      (done) => done.id,
    );
    return { ok: true, post };
  }

  /** Replace a post's content; `400` when there is no post with that id. */
  @Post("admin/news/update")
  @UseGuards(WriteRateLimitGuard)
  async update(@Body() body: unknown): Promise<AdminNewsPostResult> {
    const post = await this.write(
      body,
      SIGNED_ROUTES["admin/news/update"],
      async ({ id, ...content }, actor, now) =>
        (await this.news.update(id, content, actor, now)) ?? badRequest("no news post has that id"),
      (done) => done.id,
    );
    return { ok: true, post };
  }

  /** Delete a post; `removed: false` when there was none. */
  @Post("admin/news/remove")
  @UseGuards(WriteRateLimitGuard)
  async remove(@Body() body: unknown): Promise<{ ok: true; removed: boolean }> {
    const removed = await this.write(
      body,
      SIGNED_ROUTES["admin/news/remove"],
      (p) => this.news.remove(p.id),
      (_done, p) => p.id,
      removedDetail,
    );
    return { ok: true, removed };
  }

  /**
   * The bracket every write shares: gate, parse, a nonce-idempotent run and one audit line. The
   * line is written inside the run, so a replayed envelope logs nothing a second time. A refusal
   * inside the run leaves the nonce free for the corrected retry.
   */
  private async write<P, R>(
    body: unknown,
    route: ParsedOp<P>,
    run: (params: P, actor: DidKey, now: string, nonce: string) => Promise<R>,
    target: (result: R, params: P) => string,
    detail?: (result: R) => string | undefined,
  ): Promise<R> {
    const signed = this.gate.verify(body, route.op);
    const params = parseParams(route.params, signed.env.params);
    const { result } = await this.nonce.idempotentResult(signed, async () => {
      const done = await run(params, signed.actor, new Date().toISOString(), signed.env.nonce);
      this.logger.log(auditLine(route.op, signed.actor, target(done, params), [detail?.(done)]));
      return { result: done };
    });
    return result;
  }
}
