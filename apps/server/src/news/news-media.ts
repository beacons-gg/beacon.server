import { newsToHtml, parseNews, type NewsPost } from "@beaconsgg/protocol-types";

/**
 * Where a news post's image is: the media route on this server, under `origin`. An empty `origin`
 * gives the same-origin path the home page uses, and a public URL gives the absolute address the
 * RSS needs. With media off every image has no URL, so the renderer shows its alt text.
 */
export function newsMediaUrl(
  origin: string,
  mediaEnabled: boolean,
): (hash: string) => string | undefined {
  return (hash) => (mediaEnabled ? `${origin}/media/${encodeURIComponent(hash)}` : undefined);
}

/**
 * A post's body as HTML, by beacon.core's renderer, which escapes every text node. Images point
 * under `origin` as {@link newsMediaUrl} says. `NewsService.bodyHtml` keeps what this renders.
 */
export function newsBodyHtml(post: NewsPost, origin: string, mediaEnabled: boolean): string {
  return newsToHtml(parseNews(post.body), { mediaUrl: newsMediaUrl(origin, mediaEnabled) });
}
