import {
  MAX_NEWS_IMAGES,
  MAX_NEWS_POSTS,
  newsImages,
  type AdminNewsPostParams,
  type DidKey,
  type NewsNotice,
  type NewsPost,
} from "@beaconsgg/protocol-types";
import { KeyedMutex } from "@beaconsgg/server-runtime";
import { Injectable, type OnModuleInit } from "@nestjs/common";
import { byteCompare } from "../common/byte-order";
import { badRequest } from "../common/capability-http";
import type { MediaImageStatus, MediaRemovalGuard } from "../media/media.service";
import type { NewsStore } from "../stores/news-store";
import { newsBodyHtml } from "./news-media";

/**
 * The media store as news needs it: whether media is on, whether a hash is an image it serves, and
 * the hook every media removal runs through.
 */
export interface NewsMedia {
  readonly enabled: boolean;
  imageStatus(hash: string): Promise<MediaImageStatus>;
  guardRemoval(guard: MediaRemovalGuard): void;
}

/** Where a published or updated post is announced: the live channel. */
export interface NewsLive {
  broadcastNews(notice: NewsNotice): void;
}

/**
 * The most rendered bodies kept, across every post and every place its images point: a full feed
 * for the home page and one for the RSS. The least recently used goes first past it.
 */
export const MAX_RENDERED_BODIES = 2 * MAX_NEWS_POSTS;

/** The one key every change queues on: posts are few and change rarely. */
const WRITES = "news";

/** Newest first: by `publishedAt`, then by id, both descending. */
function newestFirst(a: NewsPost, b: NewsPost): number {
  return byteCompare(b.publishedAt, a.publishedAt) || byteCompare(b.id, a.id);
}

/** A post without its body: what the live channel's `news` event carries. */
function newsNotice(post: NewsPost): NewsNotice {
  const { body: _body, ...notice } = post;
  return notice;
}

/** Whether `post` is still in the feed at `now` (ms): its `until` has not passed. */
function isCurrent(post: NewsPost, now: number): boolean {
  return post.until === undefined || Date.parse(post.until) > now;
}

/**
 * The server's news feed (`doc/spec/admin-api.md` §7): the posts an operator publishes, served
 * signed at `GET /server/news`, as RSS at `GET /server/news.xml` and on the home page.
 *
 * **Store-backed with a synchronous write-through cache**, like the member list: a feed read is a
 * sort over a small `Map`, and every change lands in the {@link NewsStore} first. Changes run one
 * at a time. Every media removal runs in the same queue through the guard this service sets on the
 * media service, so a post can't come to show an image in the moment the image is removed.
 *
 * **Images** come from this server's own media store. A body names an image by its hash
 * (`![alt](media:<hash>)`), and a write is refused `400 invalid` when it shows more than
 * `MAX_NEWS_IMAGES`. A hash the write adds is refused while media is off, and when the store holds
 * no image under it. An image a post already showed stays through an update, so an operator can
 * still fix a title after media went off.
 */
@Injectable()
export class NewsService implements OnModuleInit {
  private readonly posts = new Map<string, NewsPost>();
  private readonly writes = new KeyedMutex();
  /** Bumped on every change, so a cache of a rendered feed knows when it is stale. */
  private version = 0;
  /** Each image hash to the posts that show it, so a media removal's check is a lookup. */
  private readonly byImage = new Map<string, Set<string>>();
  /**
   * Stored posts' rendered bodies, least recently used first, keyed by the post's id and where its
   * images point. A change to a post drops its entries, and so does its leaving the feed.
   */
  private readonly rendered = new Map<string, { id: string; html: string }>();

  constructor(
    private readonly store: NewsStore,
    private readonly media: NewsMedia,
    private readonly live?: NewsLive,
  ) {
    media.guardRemoval((hash, remove) => this.whileMediaUnused(hash, remove));
  }

  /** Hydrate the cache from the store. */
  async onModuleInit(): Promise<void> {
    for (const { updatedBy: _by, ...post } of await this.store.all()) this.cache(post);
  }

  /**
   * A key that changes whenever {@link current} at `now` may answer differently: on every change,
   * and when the next `until` after `now` passes. A cache of a rendered feed holds while it stays.
   */
  cacheKey(now: number): string {
    let next = Number.POSITIVE_INFINITY;
    for (const p of this.posts.values()) {
      if (p.until === undefined) continue;
      const until = Date.parse(p.until);
      if (until > now && until < next) next = until;
    }
    return `${this.version}:${next}`;
  }

  /** Every post, expired ones included, newest first: the admin read. */
  all(): NewsPost[] {
    return [...this.posts.values()].sort(newestFirst);
  }

  /**
   * The feed at `now` (ms): the posts whose `until` has not passed, for every game or for `game`
   * when one is given. Pinned posts first, then the newest, at most `MAX_NEWS_POSTS`.
   */
  current(now: number, game?: string): NewsPost[] {
    // A post that has left the feed is shown nowhere, so its rendered bodies go.
    for (const [key, { id }] of this.rendered) {
      const post = this.posts.get(id);
      if (!post || !isCurrent(post, now)) this.rendered.delete(key);
    }
    return [...this.posts.values()]
      .filter((p) => isCurrent(p, now))
      .filter((p) => game === undefined || p.games === undefined || p.games.includes(game))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || newestFirst(a, b))
      .slice(0, MAX_NEWS_POSTS);
  }

  /**
   * `post`'s body as HTML with its images under `origin` ({@link newsBodyHtml}), rendered once
   * per stored post and kept until the post changes or leaves the feed, at most
   * {@link MAX_RENDERED_BODIES} at once. A post that isn't the one stored under its id is rendered
   * and not kept.
   */
  bodyHtml(post: NewsPost, origin: string, mediaEnabled: boolean): string {
    if (this.posts.get(post.id) !== post) return newsBodyHtml(post, origin, mediaEnabled);
    const key = `${post.id} ${mediaEnabled ? "+" : "-"}${origin}`;
    let html = this.rendered.get(key)?.html;
    if (html === undefined) html = newsBodyHtml(post, origin, mediaEnabled);
    // Set again, so the entry moves to the most recently used end.
    this.rendered.delete(key);
    this.rendered.set(key, { id: post.id, html });
    for (const oldest of this.rendered.keys()) {
      if (this.rendered.size <= MAX_RENDERED_BODIES) break;
      this.rendered.delete(oldest);
    }
    return html;
  }

  /**
   * Publish a new post `id` at `now`, and announce it on the live channel. The admin op passes its
   * envelope's nonce (a ULID) as `id`, so a retry that runs again finds the post it made and
   * answers that post, stored and announced once.
   */
  post(id: string, content: AdminNewsPostParams, by: DidKey, now: string): Promise<NewsPost> {
    return this.writes.run(WRITES, async () => {
      const existing = this.posts.get(id);
      if (existing) return existing;
      await this.checkImages(content.body, []);
      const post = { id, ...postContent(content), publishedAt: now, updatedAt: now };
      await this.put(post, by);
      return post;
    });
  }

  /**
   * Replace post `id`'s content whole: `publishedAt` stays and `updatedAt` moves to `now`.
   *
   * @returns The post as stored, or `undefined` when there is no post `id`.
   */
  update(
    id: string,
    content: AdminNewsPostParams,
    by: DidKey,
    now: string,
  ): Promise<NewsPost | undefined> {
    return this.writes.run(WRITES, async () => {
      const current = this.posts.get(id);
      if (!current) return undefined;
      await this.checkImages(content.body, newsImages(current.body));
      const post = {
        id,
        ...postContent(content),
        publishedAt: current.publishedAt,
        updatedAt: now,
      };
      await this.put(post, by);
      return post;
    });
  }

  /** Delete post `id`; true if there was one. */
  remove(id: string): Promise<boolean> {
    return this.writes.run(WRITES, async () => {
      const removed = await this.store.remove(id);
      this.uncache(id);
      this.version += 1;
      return removed;
    });
  }

  /** The newest post that shows image `hash`, expired ones included, or `undefined`. */
  usesMedia(hash: string): NewsPost | undefined {
    const posts = [...(this.byImage.get(hash) ?? [])].flatMap((id) => this.posts.get(id) ?? []);
    return posts.sort(newestFirst)[0];
  }

  /**
   * Run `run` (a media removal) unless a post shows image `hash`, which is refused `400 invalid`
   * naming the post. Queued with the news writes, so no post can come to show the image meanwhile.
   */
  whileMediaUnused<R>(hash: string, run: () => Promise<R>): Promise<R> {
    return this.writes.run(WRITES, () => {
      const user = this.usesMedia(hash);
      if (user) {
        badRequest(`news post ${user.id} shows this image; edit or remove the post first`);
      }
      return run();
    });
  }

  /**
   * Refuse a body that shows too many images, or adds an image to `had` (the images the post
   * already showed) that this server can't show.
   */
  private async checkImages(body: string, had: readonly string[]): Promise<void> {
    const hashes = newsImages(body);
    if (hashes.length > MAX_NEWS_IMAGES) {
      badRequest(
        `a post shows at most ${MAX_NEWS_IMAGES} images, and this one shows ${hashes.length}`,
      );
    }
    const added = hashes.filter((hash) => !had.includes(hash));
    if (added.length === 0) return;
    if (!this.media.enabled) {
      badRequest("this server has media off, so a post can't show a new image");
    }
    const statuses = await Promise.all(added.map((hash) => this.media.imageStatus(hash)));
    // The first refusal in the body's order.
    added.forEach((hash, i) => {
      if (statuses[i] === "notImage") badRequest(`media ${hash} is not an image`);
      if (statuses[i] === "missing") badRequest(`the media store holds no image ${hash}`);
    });
  }

  /** Store a post, cache it and announce it while it is in the feed. */
  private async put(post: NewsPost, by: DidKey): Promise<void> {
    await this.store.put({ ...post, updatedBy: by });
    this.uncache(post.id);
    this.cache(post);
    this.version += 1;
    if (isCurrent(post, Date.parse(post.updatedAt))) this.live?.broadcastNews(newsNotice(post));
  }

  /** Hold `post` in the cache and index its images. */
  private cache(post: NewsPost): void {
    this.posts.set(post.id, post);
    for (const hash of newsImages(post.body)) {
      const ids = this.byImage.get(hash) ?? new Set<string>();
      ids.add(post.id);
      this.byImage.set(hash, ids);
    }
  }

  /** Drop post `id` from the cache, its image index entries and its rendered body. */
  private uncache(id: string): void {
    const post = this.posts.get(id);
    if (!post) return;
    this.posts.delete(id);
    for (const [key, entry] of this.rendered) if (entry.id === id) this.rendered.delete(key);
    for (const hash of newsImages(post.body)) {
      const ids = this.byImage.get(hash);
      ids?.delete(id);
      if (ids?.size === 0) this.byImage.delete(hash);
    }
  }
}

/** A post's content in the post's own field order, with `until` as ISO-8601 UTC. */
function postContent(c: AdminNewsPostParams): Omit<NewsPost, "id" | "publishedAt" | "updatedAt"> {
  return {
    title: c.title,
    summary: c.summary,
    body: c.body,
    kind: c.kind,
    pinned: c.pinned,
    ...(c.until !== undefined ? { until: new Date(c.until).toISOString() } : {}),
    ...(c.games !== undefined ? { games: c.games } : {}),
  };
}
