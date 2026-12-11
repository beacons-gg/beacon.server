import { createWallet, verifyNews } from "@beaconsgg/identity";
import {
  MAX_NEWS_IMAGES,
  MAX_NEWS_POSTS,
  NEWS_MARKER,
  type AdminNewsPostParams,
  type DidKey,
  type NewsNotice,
} from "@beaconsgg/protocol-types";
import { HttpStatus, Logger } from "@nestjs/common";
import { monotonicFactory, ulid } from "ulid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminGate } from "../common/admin-gate";
import { NonceService } from "../common/nonce.service";
import { MediaService, type MediaConfig } from "../media/media.service";
import { NewsAdminController } from "../news/news-admin.controller";
import {
  MAX_CACHED_FEEDS,
  etagMatches,
  NewsController,
  type NewsResponse,
} from "../news/news.controller";
import * as newsMedia from "../news/news-media";
import { cdata, escapeXml } from "../news/news.rss";
import { MAX_RENDERED_BODIES, NewsService } from "../news/news.service";
import type { PageRequest } from "../home/negotiate";
import { ServerIdentity } from "../server-identity";
import { memoryMedia, MemoryNewsStore, memoryNonces } from "./memory-stores";
import {
  memoryBlobStore,
  NO_LIMIT,
  rejectedWith,
  signedEnv,
  testSignedRequestGate,
} from "./test-helpers";
import { testConfig } from "./test-config";

/**
 * The news feed (`doc/spec/admin-api.md` §7): the service's feed rules and image rules, the signed
 * JSON feed and its RSS twin, and the admin ops that write it.
 */

const ADMIN = "did:key:zAdmin" as DidKey;
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const HOUR = 3_600_000;
/** Post ids in the order they are minted. */
const nextId = monotonicFactory();

function content(over: Partial<AdminNewsPostParams> = {}): AdminNewsPostParams {
  return {
    title: "Event weekend",
    summary: "Double points on Saturday.",
    body: "Bring a friend.",
    kind: "event",
    pinned: false,
    ...over,
  };
}

/**
 * A media service over memory, with media on unless told otherwise. It holds `hashes` as images,
 * `audioA` as a sound and `bloblessA` as an image record whose blob is gone. A case can turn media
 * off through `live`, the config the service reads.
 */
async function mediaWith(
  hashes: string[],
  enabled = true,
): Promise<MediaService & { live: MediaConfig }> {
  const store = memoryMedia();
  const { blob, blobs } = memoryBlobStore();
  const objects = [
    ...hashes.map((hash) => ({ hash, type: "image/webp", blob: true })),
    { hash: "audioA", type: "audio/mpeg", blob: true },
    { hash: "bloblessA", type: "image/webp", blob: false },
  ];
  for (const o of objects) {
    await store.put({
      hash: o.hash,
      type: o.type,
      size: 10,
      owner: ADMIN,
      uploadedAt: iso(T0),
      lastAccessAt: null,
      reviewedAt: null,
      reviewedBy: null,
    });
    if (o.blob) blobs.set(o.hash, Buffer.from(o.hash));
  }
  const cfg: MediaConfig = {
    enabled,
    host: "news.example",
    maxBytes: 5_000_000,
    types: ["image/webp"],
    quotaBytes: 50_000_000,
    rateMax: 60,
    rateWindowMs: 60_000,
    writeLocked: false,
  };
  return Object.assign(new MediaService(store, blob, cfg, NO_LIMIT), { live: cfg });
}

/** A news service with a recording live channel and ids that sort in the order they are minted. */
async function service(opts: { hashes?: string[]; mediaEnabled?: boolean } = {}) {
  const media = await mediaWith(opts.hashes ?? [], opts.mediaEnabled ?? true);
  const notices: NewsNotice[] = [];
  const news = new NewsService(new MemoryNewsStore(), media, {
    broadcastNews: (notice) => notices.push(notice),
  });
  return { news, media, notices };
}

describe("NewsService: the feed", () => {
  it("leaves out a post whose until has passed, and keeps it for the admin read", async () => {
    const { news } = await service();
    await news.post(nextId(), content({ title: "Gone", until: iso(T0 + HOUR) }), ADMIN, iso(T0));
    await news.post(nextId(), content({ title: "Stays" }), ADMIN, iso(T0 + 1));
    expect(news.current(T0 + HOUR - 1).map((p) => p.title)).toEqual(["Stays", "Gone"]);
    expect(news.current(T0 + HOUR).map((p) => p.title)).toEqual(["Stays"]);
    expect(news.all().map((p) => p.title)).toEqual(["Stays", "Gone"]);
  });

  it("keeps a post for every game and for the game asked about, and leaves out the others", async () => {
    const { news } = await service();
    await news.post(nextId(), content({ title: "Everyone" }), ADMIN, iso(T0));
    await news.post(nextId(), content({ title: "Kites", games: ["kites"] }), ADMIN, iso(T0 + 1));
    await news.post(nextId(), content({ title: "Other", games: ["other"] }), ADMIN, iso(T0 + 2));
    expect(news.current(T0, "kites").map((p) => p.title)).toEqual(["Kites", "Everyone"]);
    expect(news.current(T0).map((p) => p.title)).toEqual(["Other", "Kites", "Everyone"]);
  });

  it("puts pinned posts first, then the newest, and caps the feed", async () => {
    const { news } = await service();
    await news.post(
      nextId(),
      content({ title: "Rules", kind: "rules", pinned: true }),
      ADMIN,
      iso(T0),
    );
    for (let i = 1; i <= MAX_NEWS_POSTS + 5; i++) {
      await news.post(nextId(), content({ title: `Post ${i}` }), ADMIN, iso(T0 + i));
    }
    const feed = news.current(T0);
    expect(feed).toHaveLength(MAX_NEWS_POSTS);
    expect(feed.slice(0, 3).map((p) => p.title)).toEqual([
      "Rules",
      `Post ${MAX_NEWS_POSTS + 5}`,
      `Post ${MAX_NEWS_POSTS + 4}`,
    ]);
  });

  it("stores until as UTC, whatever offset the operator wrote it in", async () => {
    const { news } = await service();
    const post = await news.post(
      nextId(),
      content({ until: "2026-12-24T18:00:00+01:00" }),
      ADMIN,
      iso(T0),
    );
    expect(post.until).toBe("2026-12-24T17:00:00.000Z");
  });

  it("loads what the store holds at boot, without the admin who wrote it", async () => {
    const store = new MemoryNewsStore();
    const first = new NewsService(store, await mediaWith([]));
    const post = await first.post(nextId(), content(), ADMIN, iso(T0));
    const second = new NewsService(store, await mediaWith([]));
    await second.onModuleInit();
    expect(second.all()).toEqual([post]);
  });
});

describe("NewsService: writes", () => {
  it("answers a second post under the same id with the first, stored and announced once", async () => {
    const { news, notices } = await service();
    const id = nextId();
    const first = await news.post(id, content(), ADMIN, iso(T0));
    expect(await news.post(id, content(), ADMIN, iso(T0 + HOUR))).toEqual(first);
    expect(news.all()).toEqual([first]);
    expect(notices).toHaveLength(1);
  });

  it("update keeps publishedAt, moves updatedAt and replaces the content whole", async () => {
    const { news } = await service();
    const post = await news.post(nextId(), content({ games: ["kites"] }), ADMIN, iso(T0));
    const updated = await news.update(post.id, content({ title: "Moved" }), ADMIN, iso(T0 + HOUR));
    expect(updated).toMatchObject({
      id: post.id,
      title: "Moved",
      publishedAt: iso(T0),
      updatedAt: iso(T0 + HOUR),
    });
    expect(updated).not.toHaveProperty("games");
    expect(news.all()).toEqual([updated]);
  });

  it("update answers undefined for an unknown id and stores nothing", async () => {
    const { news } = await service();
    expect(await news.update("01JZ0000000000000000000099", content(), ADMIN, iso(T0))).toBe(
      undefined,
    );
    expect(news.all()).toEqual([]);
  });

  it("remove says whether there was a post", async () => {
    const { news } = await service();
    const post = await news.post(nextId(), content(), ADMIN, iso(T0));
    expect(await news.remove(post.id)).toBe(true);
    expect(await news.remove(post.id)).toBe(false);
    expect(news.current(T0)).toEqual([]);
  });

  it("announces a post and an update without the body, and an expired update not at all", async () => {
    const { news, notices } = await service();
    const post = await news.post(nextId(), content({ body: "Long text." }), ADMIN, iso(T0));
    await news.update(post.id, content({ until: iso(T0 + 1) }), ADMIN, iso(T0 + HOUR));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: post.id, title: "Event weekend" });
    expect(notices[0]).not.toHaveProperty("body");
  });
});

describe("NewsService: what a post shows", () => {
  const image = (hash: string) => `![A photo](media:${hash})`;

  it("indexes each post's images as posts are written, changed and removed", async () => {
    const { news } = await service({ hashes: ["hashA", "hashB"] });
    const older = await news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0));
    const newer = await news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0 + 1));
    expect(news.usesMedia("hashA")?.id).toBe(newer.id);
    await news.update(newer.id, content({ body: image("hashB") }), ADMIN, iso(T0 + 2));
    expect(news.usesMedia("hashA")?.id).toBe(older.id);
    expect(news.usesMedia("hashB")?.id).toBe(newer.id);
    await news.remove(older.id);
    expect(news.usesMedia("hashA")).toBeUndefined();

    // A boot reads the index back from the store.
    const store = new MemoryNewsStore();
    const first = new NewsService(store, await mediaWith(["hashA"]));
    const post = await first.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0));
    const second = new NewsService(store, await mediaWith([]));
    await second.onModuleInit();
    expect(second.usesMedia("hashA")?.id).toBe(post.id);
  });

  it("renders a stored post's body once per place its images point, until the post changes", async () => {
    const { news } = await service({ hashes: ["hashA"] });
    const post = await news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0));
    const rss = news.bodyHtml(post, "https://news.example", true);
    expect(rss).toContain('src="https://news.example/media/hashA"');
    expect(news.bodyHtml(post, "", true)).toContain('src="/media/hashA"');
    expect(news.bodyHtml(post, "", false)).toBe("<p>A photo</p>");
    const render = vi.spyOn(newsMedia, "newsBodyHtml");
    expect(news.bodyHtml(post, "https://news.example", true)).toBe(rss);
    expect(render).not.toHaveBeenCalled();

    const edited = await news.update(post.id, content({ body: "New text." }), ADMIN, iso(T0 + 1));
    expect(news.bodyHtml(edited!, "https://news.example", true)).toBe("<p>New text.</p>");
    expect(render).toHaveBeenCalledTimes(1);
    render.mockRestore();
  });

  it("lets go of a post's rendered body once the post leaves the feed", async () => {
    const { news } = await service();
    const post = await news.post(nextId(), content({ until: iso(T0 + HOUR) }), ADMIN, iso(T0));
    news.bodyHtml(post, "", true);
    const render = vi.spyOn(newsMedia, "newsBodyHtml");
    news.current(T0);
    news.bodyHtml(post, "", true);
    expect(render).not.toHaveBeenCalled();
    news.current(T0 + HOUR);
    news.bodyHtml(post, "", true);
    expect(render).toHaveBeenCalledTimes(1);
    render.mockRestore();
  });

  it("keeps at most a bounded number of rendered bodies, the least recently used going first", async () => {
    const { news } = await service();
    const posts = [];
    for (let i = 0; i <= MAX_RENDERED_BODIES; i++) {
      posts.push(await news.post(nextId(), content({ body: `Post ${i}.` }), ADMIN, iso(T0 + i)));
    }
    for (const post of posts) news.bodyHtml(post, "", true);
    const render = vi.spyOn(newsMedia, "newsBodyHtml");
    news.bodyHtml(posts.at(-1)!, "", true);
    expect(render).not.toHaveBeenCalled();
    news.bodyHtml(posts[0]!, "", true);
    expect(render).toHaveBeenCalledTimes(1);
    render.mockRestore();
  });
});

describe("NewsService: images", () => {
  const image = (hash: string) => `![A photo](media:${hash})`;

  it("takes a body whose images the media store holds, and says which post shows one", async () => {
    const { news } = await service({ hashes: ["hashA"] });
    const post = await news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0));
    expect(news.usesMedia("hashA")?.id).toBe(post.id);
    expect(news.usesMedia("hashB")).toBeUndefined();
  });

  it("refuses an image the media store doesn't hold, naming the hash", async () => {
    const { news } = await service({ hashes: ["hashA"] });
    const err = await rejectedWith(() =>
      news.post(
        nextId(),
        content({ body: `${image("hashA")}\n\n${image("hashB")}` }),
        ADMIN,
        iso(T0),
      ),
    );
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(err.getResponse()).toMatchObject({
      error: "invalid",
      message: expect.stringContaining("hashB"),
    });
    expect(news.all()).toEqual([]);
  });

  it("refuses any image while media is off, and takes the text alone", async () => {
    const { news } = await service({ hashes: ["hashA"], mediaEnabled: false });
    const err = await rejectedWith(() =>
      news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0)),
    );
    expect(err.getResponse()).toMatchObject({ message: expect.stringContaining("media off") });
    await expect(news.post(nextId(), content(), ADMIN, iso(T0))).resolves.toMatchObject({
      kind: "event",
    });
  });

  it("refuses more images than a post may show", async () => {
    const hashes = Array.from({ length: MAX_NEWS_IMAGES + 1 }, (_, i) => `hash${i}`);
    const { news } = await service({ hashes });
    const body = hashes.map(image).join("\n\n");
    const err = await rejectedWith(() => news.post(nextId(), content({ body }), ADMIN, iso(T0)));
    expect(err.getResponse()).toMatchObject({ message: expect.stringContaining("at most") });
  });

  it("checks an update's images the same way", async () => {
    const { news } = await service({ hashes: ["hashA"] });
    const post = await news.post(nextId(), content(), ADMIN, iso(T0));
    const err = await rejectedWith(() =>
      news.update(post.id, content({ body: image("hashZ") }), ADMIN, iso(T0)),
    );
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(news.all()[0]?.body).toBe("Bring a friend.");
  });

  it("refuses a sound and an image whose blob is gone, each with its reason", async () => {
    const { news } = await service();
    const audio = await rejectedWith(() =>
      news.post(nextId(), content({ body: image("audioA") }), ADMIN, iso(T0)),
    );
    expect(audio.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(audio.getResponse()).toMatchObject({ message: "media audioA is not an image" });
    const blobless = await rejectedWith(() =>
      news.post(nextId(), content({ body: image("bloblessA") }), ADMIN, iso(T0)),
    );
    expect(blobless.getResponse()).toMatchObject({
      message: "the media store holds no image bloblessA",
    });
  });

  it("lets an update keep the images a post had after media went off, and add none", async () => {
    const { news, media } = await service({ hashes: ["hashA", "hashB"] });
    const post = await news.post(nextId(), content({ body: image("hashA") }), ADMIN, iso(T0));
    media.live.enabled = false;
    const edited = await news.update(
      post.id,
      content({ title: "Fixed title", body: image("hashA") }),
      ADMIN,
      iso(T0 + 1),
    );
    expect(edited?.title).toBe("Fixed title");
    const err = await rejectedWith(() =>
      news.update(
        post.id,
        content({ body: `${image("hashA")}\n\n${image("hashB")}` }),
        ADMIN,
        iso(T0),
      ),
    );
    expect(err.getResponse()).toMatchObject({ message: expect.stringContaining("media off") });
  });

  it("still caps the images an update shows, the ones the post had included", async () => {
    const hashes = Array.from({ length: MAX_NEWS_IMAGES + 1 }, (_, i) => `hash${i}`);
    const { news } = await service({ hashes });
    const shown = hashes.slice(0, MAX_NEWS_IMAGES).map(image).join("\n\n");
    const post = await news.post(nextId(), content({ body: shown }), ADMIN, iso(T0));
    const err = await rejectedWith(() =>
      news.update(
        post.id,
        content({ body: `${shown}\n\n${image(hashes.at(-1)!)}` }),
        ADMIN,
        iso(T0),
      ),
    );
    expect(err.getResponse()).toMatchObject({ message: expect.stringContaining("at most") });
  });

  it("refuses a media removal while a post, even an expired one, shows the image", async () => {
    const { news, media } = await service({ hashes: ["hashA"] });
    const post = await news.post(
      nextId(),
      content({ body: image("hashA"), until: iso(T0 + 1) }),
      ADMIN,
      iso(T0),
    );
    const err = await rejectedWith(() => media.remove("hashA"));
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(err.getResponse()).toMatchObject({ message: expect.stringContaining(post.id) });
    expect(await media.imageStatus("hashA")).toBe("image");
    await news.remove(post.id);
    expect(await media.remove("hashA")).toBe(true);
    expect(await media.imageStatus("hashA")).toBe("missing");
  });
});

/** A recording stand-in for the Express response. */
type FakeRes = NewsResponse & {
  statusCode: number;
  headers: Record<string, string>;
  body: string | undefined;
  ended: boolean;
};

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    send(body) {
      res.body = String(body);
    },
    end() {
      res.ended = true;
    },
  };
  return res;
}

const req = (headers: PageRequest["headers"] = {}): PageRequest => ({ headers });

/** `GET /server/news`, `?game=` as given, and what it answered. */
function getFeed(
  controller: NewsController,
  game?: unknown,
  headers: PageRequest["headers"] = {},
): FakeRes {
  const res = fakeRes();
  controller.feed(game, req(headers), res);
  return res;
}

/** `GET /server/news.xml` and what it answered. */
function getRss(controller: NewsController, headers: PageRequest["headers"] = {}): FakeRes {
  const res = fakeRes();
  controller.rss(req(headers), res);
  return res;
}

/** The public controller over a booted identity and a news service. */
async function publicHarness(opts: { env?: NodeJS.ProcessEnv; mediaEnabled?: boolean } = {}) {
  const config = {
    ...testConfig({
      BEACON_HOST: "news.example",
      BEACON_PUBLIC_URL: "https://news.example/",
      ...opts.env,
    }),
    mediaEnabled: opts.mediaEnabled ?? true,
  };
  const identity = new ServerIdentity(config);
  await identity.onModuleInit();
  const { news } = await service({ hashes: ["hashA"] });
  return { controller: new NewsController(news, identity, config), news, identity, config };
}

describe("GET /server/news", () => {
  it("answers the current posts signed by the server key, which verifyNews accepts", async () => {
    const { controller, news, identity } = await publicHarness();
    await news.post(nextId(), content({ title: "Hello" }), ADMIN, iso(Date.now()));
    const res = getFeed(controller);
    const feed: unknown = JSON.parse(res.body ?? "");
    expect(verifyNews(feed)).toBe(true);
    expect(feed).toMatchObject({ host: "news.example", key: identity.account.did });
    expect((feed as { posts: Array<{ title: string }> }).posts.map((p) => p.title)).toEqual([
      "Hello",
    ]);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("leaves out other games' posts for ?game=, and refuses a malformed game", async () => {
    const { controller, news } = await publicHarness();
    await news.post(
      nextId(),
      content({ title: "Kites", games: ["kites"] }),
      ADMIN,
      iso(Date.now()),
    );
    await news.post(
      nextId(),
      content({ title: "Other", games: ["other"] }),
      ADMIN,
      iso(Date.now()),
    );
    const res = getFeed(controller, "kites");
    const posts = (JSON.parse(res.body ?? "") as { posts: Array<{ title: string }> }).posts;
    expect(posts.map((p) => p.title)).toEqual(["Kites"]);

    for (const bad of ["Not A Slug", ["kites", "other"], ""]) {
      const err = await rejectedWith(() => controller.feed(bad, req(), fakeRes()));
      expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(err.getResponse()).toMatchObject({ error: "invalid" });
    }
  });

  it("sends an ETag that holds until a post changes, and answers 304 to it", async () => {
    const { controller, news } = await publicHarness();
    const post = await news.post(nextId(), content(), ADMIN, iso(Date.now()));
    const first = getFeed(controller);
    const etag = first.headers["etag"] ?? "";
    // Weak: the body it stands for is signed again with a new `updated` and `proof`.
    expect(etag).toMatch(/^W\/"[\w-]+"$/);

    for (const held of [etag, etag.slice(2), `"other", ${etag}`]) {
      const again = getFeed(controller, undefined, { "if-none-match": held });
      expect(again.statusCode).toBe(304);
      expect(again.ended).toBe(true);
      expect(again.body).toBeUndefined();
    }

    await news.update(post.id, content({ title: "Changed" }), ADMIN, iso(Date.now()));
    const changed = getFeed(controller, undefined, { "if-none-match": etag });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers["etag"]).not.toBe(etag);
  });

  it("reuses the signed feed until a post is written, per set of posts a game gets", async () => {
    const { controller, news, identity } = await publicHarness();
    const sign = vi.spyOn(identity, "news");
    await news.post(nextId(), content(), ADMIN, iso(Date.now()));
    await news.post(nextId(), content({ games: ["other"] }), ADMIN, iso(Date.now()));
    const bodies = [undefined, undefined, "kites", "kites"].map((game) => {
      const res = getFeed(controller, game);
      return res.body;
    });
    expect(sign).toHaveBeenCalledTimes(2);
    expect(bodies[1]).toBe(bodies[0]);

    await news.post(nextId(), content({ title: "Second" }), ADMIN, iso(Date.now()));
    const res = getFeed(controller);
    expect(sign).toHaveBeenCalledTimes(3);
    expect(res.body).toContain("Second");
  });

  it("signs once for every slug that gets the same posts, and keeps that feed past the cap", async () => {
    const { controller, news, identity } = await publicHarness();
    await news.post(nextId(), content({ title: "Everyone" }), ADMIN, iso(Date.now()));
    await news.post(
      nextId(),
      content({ title: "Kites", games: ["kites"] }),
      ADMIN,
      iso(Date.now()),
    );
    const sign = vi.spyOn(identity, "news");
    // Made-up slugs that no post names all get the posts for every game only.
    const first = getFeed(controller, "made-up-0");
    for (let i = 1; i <= MAX_CACHED_FEEDS + 2; i++) getFeed(controller, `made-up-${i}`);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(getFeed(controller, "made-up-x").body).toBe(first.body);
    getFeed(controller, "kites");
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("keeps the no-game feed and the every-game feed when the cache overflows", async () => {
    const { controller, news, identity } = await publicHarness();
    await news.post(nextId(), content({ title: "Everyone" }), ADMIN, iso(Date.now()));
    const games = Array.from({ length: MAX_CACHED_FEEDS }, (_, i) => `game-${i}`);
    for (const game of games) {
      await news.post(nextId(), content({ games: [game] }), ADMIN, iso(Date.now()));
    }
    const sign = vi.spyOn(identity, "news");
    getFeed(controller);
    getFeed(controller, "made-up");
    for (const game of games) getFeed(controller, game);
    const signed = sign.mock.calls.length;
    expect(signed).toBe(2 + MAX_CACHED_FEEDS);
    getFeed(controller);
    getFeed(controller, "made-up");
    expect(sign).toHaveBeenCalledTimes(signed);
    getFeed(controller, games[0]);
    expect(sign).toHaveBeenCalledTimes(signed + 1);
  });

  it("keeps the signed feeds when only what the RSS shows changes", async () => {
    const { controller, news, identity, config } = await publicHarness();
    await news.post(nextId(), content(), ADMIN, iso(Date.now()));
    const sign = vi.spyOn(identity, "news");
    getFeed(controller);
    const before = getRss(controller).body;
    config.mediaEnabled = !config.mediaEnabled;
    config.publicUrl = "https://elsewhere.example";
    getFeed(controller);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(getRss(controller).body).not.toBe(before);
  });

  it("renders again when a post expires, with no write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      const { controller, news } = await publicHarness();
      await news.post(nextId(), content({ title: "Short", until: iso(T0 + HOUR) }), ADMIN, iso(T0));
      const titles = (): string[] => {
        const res = getFeed(controller);
        return (JSON.parse(res.body ?? "") as { posts: Array<{ title: string }> }).posts.map(
          (p) => p.title,
        );
      };
      expect(titles()).toEqual(["Short"]);
      vi.setSystemTime(T0 + HOUR);
      expect(titles()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches If-None-Match lists, a weak tag and a star", () => {
    expect(etagMatches('"a", "b"', '"b"')).toBe(true);
    expect(etagMatches('W/"b"', '"b"')).toBe(true);
    expect(etagMatches('"b"', 'W/"b"')).toBe(true);
    expect(etagMatches("*", '"b"')).toBe(true);
    expect(etagMatches('"a"', '"b"')).toBe(false);
    expect(etagMatches(undefined, '"b"')).toBe(false);
  });
});

/**
 * A small well-formedness check: tags nest and close, attributes are quoted, and text outside a
 * CDATA section holds no `<` and no `&` that does not start an entity.
 */
function assertWellFormed(xml: string): void {
  const body = xml.replace(/^<\?xml [^?]*\?>/, "");
  const textOk = (text: string) => expect(text).not.toMatch(/<|&(?!(amp|lt|gt|quot|apos);)/);
  const token =
    /<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[A-Za-z][\w:.-]*="[^"]*")*)\s*(\/?)>/g;
  const stack: string[] = [];
  let last = 0;
  let roots = 0;
  for (const m of body.matchAll(token)) {
    textOk(body.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] === undefined) continue;
    for (const attr of (m[3] ?? "").matchAll(/="([^"]*)"/g)) textOk(attr[1] ?? "");
    if (m[1] === "/") expect(stack.pop()).toBe(m[2]);
    else if (m[4] !== "/") {
      if (stack.length === 0) roots += 1;
      stack.push(m[2]);
    }
  }
  textOk(body.slice(last));
  expect(stack).toEqual([]);
  expect(roots).toBe(1);
}

describe("GET /server/news.xml", () => {
  it("is well-formed RSS 2.0 that escapes the operator's text", async () => {
    const { controller, news } = await publicHarness({
      env: { BEACON_NAME: "Rookery & <Co>", BEACON_DESCRIPTION: "Walks & talks" },
    });
    const post = await news.post(
      nextId(),
      content({
        title: "Tom & Jerry <script>",
        summary: 'A "quoted" > line',
        body: "Ends with ]]> and <b>tags</b> & more.",
        kind: "maintenance",
      }),
      ADMIN,
      "2026-12-01T12:00:00.000Z",
    );
    const res = getRss(controller);
    const xml = res.body ?? "";
    expect(res.headers["content-type"]).toBe("application/rss+xml; charset=utf-8");
    assertWellFormed(xml);
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain("<title>Rookery &amp; &lt;Co&gt;</title>");
    expect(xml).toContain("<link>https://news.example/</link>");
    expect(xml).toContain("<description>Walks &amp; talks</description>");
    expect(xml).toContain("<title>Tom &amp; Jerry &lt;script&gt;</title>");
    expect(xml).toContain(`<guid isPermaLink="false">${post.id}</guid>`);
    expect(xml).toContain(`<link>https://news.example/#news-${post.id}</link>`);
    expect(xml).toContain("<pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate>");
    expect(xml).toContain("<category>maintenance</category>");
    expect(xml).toContain("<description>A &quot;quoted&quot; &gt; line</description>");
    expect(xml).toContain("&lt;b&gt;tags&lt;/b&gt;");
    expect(xml).not.toContain("<script>");
  });

  it("splits a ]]> across two CDATA sections, so the text reads back whole", () => {
    const wrapped = cdata("a]]>b");
    const text = [...wrapped.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((m) => m[1]).join("");
    expect(text).toBe("a]]>b");
  });

  it("drops the characters XML can't carry, and keeps tabs, newlines and emoji", () => {
    expect(escapeXml("a\u0000b\u0008c\ud800")).toBe("abc");
    expect(escapeXml("a\tb\nc \u{1F680}")).toBe("a\tb\nc \u{1F680}");
    expect(cdata("x\u0001y")).toBe("<![CDATA[xy]]>");
  });

  it("shows an image at its absolute URL with media on, and its alt text with media off", async () => {
    const body = "![Sunset over the lake](media:hashA)";
    const on = await publicHarness({ mediaEnabled: true });
    await on.news.post(nextId(), content({ body }), ADMIN, iso(Date.now()));
    const onRes = getRss(on.controller);
    expect(onRes.body).toContain('<img src="https://news.example/media/hashA"');

    // A post written while media was on, served after it went off.
    const off = await publicHarness({ mediaEnabled: false });
    await off.news.post(nextId(), content({ body }), ADMIN, iso(Date.now()));
    const offRes = getRss(off.controller);
    expect(offRes.body).not.toContain("<img");
    expect(offRes.body).toContain("<p>Sunset over the lake</p>");
  });

  it("links no item while the home page, which holds the anchors, is off", async () => {
    const { controller, news } = await publicHarness({ env: { BEACON_HOME: "off" } });
    await news.post(nextId(), content(), ADMIN, iso(Date.now()));
    const res = getRss(controller);
    expect(res.body).not.toContain("/#news-");
    // The channel links to the feed itself rather than a page that answers 404.
    expect(res.body).toContain("<link>https://news.example/server/news.xml</link>");
  });

  it("dates the document when it was rendered, so removing the newest post moves it forward", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      const { controller, news } = await publicHarness();
      await news.post(nextId(), content(), ADMIN, iso(T0 - HOUR));
      const newest = await news.post(nextId(), content(), ADMIN, iso(T0));
      expect(getRss(controller).body).toContain(
        `<lastBuildDate>${new Date(T0).toUTCString()}</lastBuildDate>`,
      );
      vi.setSystemTime(T0 + HOUR);
      await news.remove(newest.id);
      expect(getRss(controller).body).toContain(
        `<lastBuildDate>${new Date(T0 + HOUR).toUTCString()}</lastBuildDate>`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses the rendered document until a post is written", async () => {
    const { controller, news } = await publicHarness();
    const current = vi.spyOn(news, "current");
    const read = () => {
      const res = getRss(controller);
      return res.body ?? "";
    };
    read();
    read();
    expect(current).toHaveBeenCalledTimes(1);
    await news.post(nextId(), content({ title: "Fresh" }), ADMIN, iso(Date.now()));
    expect(read()).toContain("Fresh");
    expect(current).toHaveBeenCalledTimes(2);
  });

  it("answers 304 to its own ETag", async () => {
    const { controller } = await publicHarness();
    const first = getRss(controller);
    const again = getRss(controller, { "if-none-match": first.headers["etag"] });
    expect(again.statusCode).toBe(304);
  });
});

describe("the news capability marker", () => {
  it("is advertised whatever the operator enabled", () => {
    expect(testConfig({}).capabilities).toContain(NEWS_MARKER);
  });
});

describe("admin.news.*", () => {
  afterEach(() => vi.restoreAllMocks());

  async function adminHarness() {
    const admin = createWallet();
    const nonce = new NonceService(memoryNonces(), {
      retentionMs: 10 * 60_000,
      writeLocked: false,
    });
    const { news, notices } = await service({ hashes: ["hashA"] });
    const controller = new NewsAdminController(
      new AdminGate(testSignedRequestGate(), nonce, [admin.account.did]),
      news,
      nonce,
    );
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, "log").mockImplementation((msg: unknown) => {
      lines.push(String(msg));
    });
    return { admin, controller, news, notices, lines, nonce };
  }

  const as = (wallet: ReturnType<typeof createWallet>, op: string, params = {}) =>
    signedEnv(wallet, op, params, undefined, null);

  it("posts, updates, fetches and removes, one audit line per write", async () => {
    const { admin, controller, lines } = await adminHarness();
    const { post } = await controller.post(as(admin, "admin.news.post", content()));
    expect(post).toMatchObject({ title: "Event weekend", publishedAt: post.updatedAt });

    const { post: updated } = await controller.update(
      as(admin, "admin.news.update", { id: post.id, ...content({ title: "Moved" }) }),
    );
    expect(updated).toMatchObject({ id: post.id, title: "Moved", publishedAt: post.publishedAt });

    const { posts } = await controller.fetch(as(admin, "admin.news.fetch"));
    expect(posts).toEqual([updated]);

    expect(await controller.remove(as(admin, "admin.news.remove", { id: post.id }))).toEqual({
      ok: true,
      removed: true,
    });
    expect(lines).toEqual([
      `admin.news.post actor=${admin.account.did} target=${post.id}`,
      `admin.news.update actor=${admin.account.did} target=${post.id}`,
      `admin.news.remove actor=${admin.account.did} target=${post.id} removed=true`,
    ]);
  });

  it("answers a replayed post with the first post, and publishes and audits it once", async () => {
    const { admin, controller, news, notices, lines } = await adminHarness();
    const env = as(admin, "admin.news.post", content());
    const first = await controller.post(env);
    expect(await controller.post(env)).toEqual(first);
    expect(news.all()).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  it("makes one post of a retried envelope whose first answer was never remembered", async () => {
    const { admin, controller, news, notices, nonce } = await adminHarness();
    vi.spyOn(nonce, "rememberResult").mockRejectedValueOnce(new Error("database went away"));
    const env = as(admin, "admin.news.post", content());
    await expect(controller.post(env)).rejects.toThrow("database went away");
    const { post } = await controller.post(env);
    expect(post.id).toBe(env.nonce);
    expect(news.all()).toEqual([post]);
    expect(notices).toHaveLength(1);
  });

  it("refuses an update of an unknown post, and a remove of one is a clean false", async () => {
    const { admin, controller } = await adminHarness();
    const id = "01JZ0000000000000000000099";
    const err = await rejectedWith(() =>
      controller.update(as(admin, "admin.news.update", { id, ...content() })),
    );
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(await controller.remove(as(admin, "admin.news.remove", { id }))).toEqual({
      ok: true,
      removed: false,
    });
  });

  it("refuses an image the store doesn't hold, and leaves the nonce free for the retry", async () => {
    const { admin, controller } = await adminHarness();
    const nonce = ulid();
    const bad = signedEnv(
      admin,
      "admin.news.post",
      content({ body: "![x](media:hashZ)" }),
      nonce,
      null,
    );
    expect((await rejectedWith(() => controller.post(bad))).getStatus()).toBe(400);
    const good = signedEnv(admin, "admin.news.post", content(), nonce, null);
    await expect(controller.post(good)).resolves.toMatchObject({ ok: true });
  });

  it("refuses a signer who is not an admin, and a replayed fetch", async () => {
    const { admin, controller } = await adminHarness();
    const stranger = await rejectedWith(() =>
      controller.post(as(createWallet(), "admin.news.post", content())),
    );
    expect(stranger.getStatus()).toBe(HttpStatus.FORBIDDEN);
    const fetch = as(admin, "admin.news.fetch");
    await controller.fetch(fetch);
    expect((await rejectedWith(() => controller.fetch(fetch))).getStatus()).toBe(
      HttpStatus.CONFLICT,
    );
  });
});
