import type { NewsPost } from "@beaconsgg/protocol-types";
import { escapeHtml } from "../home/home.render";

/**
 * The news feed as RSS 2.0 (`GET /server/news.xml`), for a player who follows the server in a feed
 * reader. Each body is rendered to HTML by the beacon.core renderer, which escapes every text node,
 * and carried in `content:encoded`. Everything else is XML text, escaped here.
 */

/** What the channel says about the server. */
export interface NewsChannel {
  /** The server's name, or its host. */
  title: string;
  /** The server's public URL, without a trailing slash. */
  origin: string;
  /** The descriptor's description, if the operator gave one. */
  description: string | undefined;
  /**
   * Whether the home page is on. It lists every current post under the anchor `#news-<id>`, which
   * is each item's `<link>`, and the page is the channel's `<link>`. With the home page off an item
   * has no link, and the channel links to the feed itself.
   */
  homeEnabled: boolean;
}

/** What XML 1.0 can't carry at all, even escaped: most C0 controls and lone surrogates. */
const NOT_XML = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/**
 * Escape text for XML content and double-quoted attributes: the home page's HTML escaping (XML
 * reads its `&#39;` as well), after dropping what XML can't carry.
 */
export function escapeXml(value: string): string {
  return escapeHtml(value.replace(NOT_XML, ""));
}

/** `value` as one or more CDATA sections: a `]]>` inside it is split across two. */
export function cdata(value: string): string {
  return `<![CDATA[${value.replace(NOT_XML, "").replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

/** An ISO-8601 time as RFC 822, the date format RSS 2.0 uses. */
const rfc822 = (iso: string): string => new Date(iso).toUTCString();

function item(channel: NewsChannel, post: NewsPost, html: string): string {
  const link = `${channel.origin}/#news-${encodeURIComponent(post.id)}`;
  return [
    "<item>",
    `<title>${escapeXml(post.title)}</title>`,
    ...(channel.homeEnabled ? [`<link>${escapeXml(link)}</link>`] : []),
    `<guid isPermaLink="false">${escapeXml(post.id)}</guid>`,
    `<pubDate>${rfc822(post.publishedAt)}</pubDate>`,
    `<category>${escapeXml(post.kind)}</category>`,
    `<description>${escapeXml(post.summary)}</description>`,
    `<content:encoded>${cdata(html)}</content:encoded>`,
    "</item>",
  ].join("\n");
}

/**
 * The RSS 2.0 document for `posts`, in the order given, rendered at `built` (ISO-8601). `html`
 * gives each post's body as HTML with absolute image URLs (`NewsService.bodyHtml`, which keeps what
 * it renders).
 */
export function renderNewsRss(
  channel: NewsChannel,
  posts: readonly NewsPost[],
  html: (post: NewsPost) => string,
  built: string,
): string {
  const description = channel.description ?? `News from ${channel.title}`;
  const self = `${channel.origin}/server/news.xml`;
  const link = channel.homeEnabled ? `${channel.origin}/` : self;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" ' +
      'xmlns:atom="http://www.w3.org/2005/Atom">',
    "<channel>",
    `<title>${escapeXml(channel.title)}</title>`,
    `<link>${escapeXml(link)}</link>`,
    `<description>${escapeXml(description)}</description>`,
    `<atom:link href="${escapeXml(self)}" rel="self" ` + 'type="application/rss+xml"/>',
    `<lastBuildDate>${rfc822(built)}</lastBuildDate>`,
    ...posts.map((p) => item(channel, p, html(p))),
    "</channel>",
    "</rss>",
    "",
  ].join("\n");
}
