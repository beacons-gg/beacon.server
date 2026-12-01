import { createHash } from "node:crypto";
import { ANY_GAME, conformsTo, gameSlugSchema, type NewsPost } from "@beaconsgg/protocol-types";
import { Controller, Get, Inject, Query, Req, Res, UseGuards } from "@nestjs/common";
import { badRequest } from "../common/capability-http";
import { NewsRateLimitGuard } from "../common/read-rate-limit.guard";
import { publicOrigin, type ServerConfig } from "../config";
import { type HttpResponse } from "../home/home.controller";
import type { PageRequest } from "../home/negotiate";
import { displayName, ServerIdentity } from "../server-identity";
import { SERVER_CONFIG } from "../settings/live-config";
import { renderNewsRss, type NewsChannel } from "./news.rss";
import { NewsService } from "./news.service";

/** The slice of an Express response the controller uses: the home page's, and a `304`. */
export interface NewsResponse extends HttpResponse {
  status(code: number): NewsResponse;
  end(): void;
}

/** A strong `ETag` for `content`. */
export function etagOf(content: string): string {
  return `"${createHash("sha256").update(content).digest("base64url").slice(0, 27)}"`;
}

/** `etag` without its weak marker. */
const opaque = (etag: string): string => etag.replace(/^W\//, "");

/**
 * Whether an `If-None-Match` header matches `etag`: `*`, or a listed tag. The comparison is weak,
 * as RFC 9110 says a `GET` compares, so a `W/` on either side still matches.
 */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const tags = (Array.isArray(header) ? header.join(",") : header).split(",").map((t) => t.trim());
  return tags.some((t) => t === "*" || opaque(t) === opaque(etag));
}

/** A rendered answer, kept while the feed it shows stays the same. */
interface Rendered {
  etag: string;
  body: string;
}

/**
 * The most JSON feeds kept at once, one per set of posts a `game` gets. Any slug is a valid ask
 * and a signed feed can run to megabytes, so past this many the cache starts over. The feed with
 * no `game` and the feed of the posts for every game only (which a slug no post names gets too)
 * are kept through that.
 */
export const MAX_CACHED_FEEDS = 16;

/** The cache slot of the JSON feed of `posts`: their ids, which decide everything it says. */
const feedSlot = (posts: readonly NewsPost[]): string => posts.map((p) => p.id).join(",");

/**
 * The server's news feed, public and unsigned to ask for (`doc/spec/admin-api.md` §7).
 *
 * `GET /server/news` answers the current posts as a `NewsFeed` signed by the server's key,
 * like the descriptor, so a game shows a post under the server's name and a mirror can't fake one.
 * `?game=<slug>` leaves out the posts meant for other games. `GET /server/news.xml` answers the
 * same posts for every game as RSS 2.0, for a feed reader.
 *
 * **Cached.** A post's body runs to 20,000 characters and a feed holds 100 posts, so each answer is
 * rendered (and the JSON feed signed) once and kept while `NewsService.cacheKey` stays, which
 * changes on every write and when the next post expires. The RSS is also kept apart under the live
 * settings its channel shows, so a change to those renders the RSS again and leaves the signed
 * feeds alone. A signed feed's `updated` and the RSS's `lastBuildDate` are when each was rendered.
 * Each body's HTML is kept by the news service, which the home page shares.
 *
 * Both send an `ETag` and answer `304` to a matching `If-None-Match`, so a poller is cheaper still.
 * The JSON feed's tag is weak: it covers the key and the posts, while the `updated` and `proof` of
 * the body it stands for change each time the feed is signed again.
 */
@Controller()
export class NewsController {
  /** What the kept JSON feeds were rendered under; a change starts them over. */
  private feedsKey = "";
  private readonly feeds = new Map<string, Rendered>();
  private rssDoc: { key: string; doc: Rendered } | undefined;

  constructor(
    private readonly news: NewsService,
    private readonly identity: ServerIdentity,
    @Inject(SERVER_CONFIG) private readonly config: ServerConfig,
  ) {}

  @Get("server/news")
  @UseGuards(NewsRateLimitGuard)
  feed(@Query("game") game: unknown, @Req() req: PageRequest, @Res() res: NewsResponse): void {
    if (game !== undefined && !conformsTo(gameSlugSchema, game)) {
      badRequest("game must be one game slug");
    }
    const now = Date.now();
    const key = this.news.cacheKey(now);
    if (key !== this.feedsKey) {
      this.feeds.clear();
      this.feedsKey = key;
    }
    const posts = this.news.current(now, game);
    const slot = feedSlot(posts);
    let feed = this.feeds.get(slot);
    if (!feed) {
      feed = {
        etag: `W/${etagOf(JSON.stringify([this.identity.account.did, posts]))}`,
        body: JSON.stringify(this.identity.news(posts, new Date(now).toISOString())),
      };
      if (this.feeds.size >= MAX_CACHED_FEEDS) this.evictFeeds(now);
      this.feeds.set(slot, feed);
    }
    this.reply(req, res, feed, "application/json; charset=utf-8");
  }

  @Get("server/news.xml")
  @UseGuards(NewsRateLimitGuard)
  rss(@Req() req: PageRequest, @Res() res: NewsResponse): void {
    const now = Date.now();
    const facts = this.identity.descriptorFacts();
    const channel: NewsChannel = {
      title: displayName(facts),
      origin: publicOrigin(this.config),
      description: facts.description,
      homeEnabled: this.config.homeEnabled,
    };
    const mediaEnabled = this.config.mediaEnabled;
    // The live settings the document shows; `homeEnabled` and the key are deploy-time.
    const key = JSON.stringify([
      this.news.cacheKey(now),
      channel.title,
      channel.origin,
      channel.description,
      mediaEnabled,
    ]);
    if (this.rssDoc?.key !== key) {
      const xml = renderNewsRss(
        channel,
        this.news.current(now),
        (p) => this.news.bodyHtml(p, channel.origin, mediaEnabled),
        new Date(now).toISOString(),
      );
      this.rssDoc = { key, doc: { etag: etagOf(xml), body: xml } };
    }
    this.reply(req, res, this.rssDoc.doc, "application/rss+xml; charset=utf-8");
  }

  /** Start the JSON feeds over, keeping the no-game feed and the every-game-only feed. */
  private evictFeeds(now: number): void {
    // `*` is never a slug a post names, so it gets the posts for every game only.
    const keep = new Set([
      feedSlot(this.news.current(now)),
      feedSlot(this.news.current(now, ANY_GAME)),
    ]);
    for (const slot of this.feeds.keys()) if (!keep.has(slot)) this.feeds.delete(slot);
  }

  /** Send `doc`, or `304` when the caller already holds its `ETag`. */
  private reply(req: PageRequest, res: NewsResponse, doc: Rendered, contentType: string): void {
    res.setHeader("ETag", doc.etag);
    // Kept, but asked about again each time: a post can change at any moment.
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (etagMatches(req.headers["if-none-match"], doc.etag)) {
      res.status(304).end();
      return;
    }
    res.setHeader("Content-Type", contentType);
    res.send(doc.body);
  }
}
