import {
  EMOJI_SUGGESTION_LIMIT,
  TWEMOJI_PNG_BASE,
  TWEMOJI_SVG_BASE,
} from "./constants";
import type { CatalogEmoji } from "./emojiCatalog";
import { UNICODE_EMOJI_CODEPOINTS } from "./unicodeEmojiData";

function unicodeHex(name: string): string | null {
  return UNICODE_EMOJI_CODEPOINTS[name] ?? null;
}

/** Twemoji PNG URL — suggestion thumbnails and stamp imports (need raster alpha). */
export function unicodeEmojiPngUrl(name: string): string | null {
  const hex = unicodeHex(name);
  if (!hex) return null;
  return `${TWEMOJI_PNG_BASE}/${hex}.png`;
}

/** Twemoji SVG URL — default (non-stamp) imports as vectors. */
export function unicodeEmojiSvgUrl(name: string): string | null {
  const hex = unicodeHex(name);
  if (!hex) return null;
  return `${TWEMOJI_SVG_BASE}/${hex}.svg`;
}

export function hasUnicodeEmoji(name: string): boolean {
  return name in UNICODE_EMOJI_CODEPOINTS;
}

/** Filter Unicode shortcodes like Slack catalog search (prefix, then contains). */
export function filterUnicodeEmoji(
  query: string,
  limit = EMOJI_SUGGESTION_LIMIT
): CatalogEmoji[] {
  const q = query.trim().replace(/^:+|:+$/g, "").toLowerCase();
  const names = Object.keys(UNICODE_EMOJI_CODEPOINTS);

  const pick = (list: string[]): CatalogEmoji[] =>
    list.slice(0, limit).map((name) => ({
      name,
      // Thumbnails stay PNG — Figma suggestion icons load these as images.
      url: unicodeEmojiPngUrl(name)!,
    }));

  if (!q) {
    return pick(names);
  }

  const prefix: string[] = [];
  const contains: string[] = [];
  for (const name of names) {
    if (name.startsWith(q)) prefix.push(name);
    else if (name.includes(q)) contains.push(name);
  }

  return pick([...prefix, ...contains]);
}

export function mergeEmojiMatches(
  custom: CatalogEmoji[],
  unicode: CatalogEmoji[],
  limit = EMOJI_SUGGESTION_LIMIT
): { matches: CatalogEmoji[]; customNames: Set<string> } {
  const customNames = new Set(custom.map((e) => e.name));
  const merged: CatalogEmoji[] = [...custom];
  for (const item of unicode) {
    if (customNames.has(item.name)) continue;
    merged.push(item);
    if (merged.length >= limit) break;
  }
  return { matches: merged.slice(0, limit), customNames };
}
