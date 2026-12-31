// SPDX-License-Identifier: GPL-3.0-or-later

// Pages for the mock reader: generated images, portrait pages for manga with one double
// spread, long strips for webtoons.
import type { components } from "@/api/schema.gen";

type S = components["schemas"];

export function pageCount(chapter: S["UnifiedChapter"], sourceId?: string): number {
  // A test can give each source's copies a length of their own, to tell them apart.
  const own = typeof sessionStorage === "undefined" ? undefined : sessionStorage.getItem("panelarr-mock-source-pages");
  if (own && sourceId && sourceId in JSON.parse(own)) return (JSON.parse(own) as Record<string, number>)[sourceId] ?? 0;
  // A browser test can ask for chapters of a given length, for this tab.
  const asked = typeof sessionStorage === "undefined" ? 0 : Number(sessionStorage.getItem("panelarr-mock-pages"));
  if (asked > 0) return asked;
  return 10 + (Math.round(chapter.number ?? 3) % 5);
}

/** Is page `index` a double spread (wide)? One per manga chapter, to try double-page mode. */
export function isSpread(index: number, strip: boolean): boolean {
  return !strip && index === 5;
}

export function pageSvg(
  chapter: S["UnifiedChapter"],
  index: number,
  strip: boolean,
  varied = false,
  source = "",
): string {
  const spread = isSpread(index, strip);
  // Varied: long-strip pages of different heights, as real chapters have.
  const tall = varied ? 1400 + ((index * 731) % 2200) : 2400;
  const [w, h] = strip ? [800, tall] : spread ? [1600, 1150] : [800, 1150];
  const hue = Math.round(((chapter.number ?? 0) * 47 + index * 13) % 360);
  const panels = strip
    ? `<rect x="40" y="120" width="720" height="900" rx="8" fill="hsl(${hue} 40% 85%)"/><rect x="40" y="1300" width="720" height="900" rx="8" fill="hsl(${hue} 40% 78%)"/>`
    : `<rect x="40" y="40" width="${w - 80}" height="${h * 0.45}" rx="6" fill="hsl(${hue} 40% 85%)"/><rect x="40" y="${h * 0.5}" width="${(w - 100) / 2}" height="${h * 0.45}" rx="6" fill="hsl(${hue} 40% 78%)"/><rect x="${w / 2 + 10}" y="${h * 0.5}" width="${(w - 100) / 2}" height="${h * 0.45}" rx="6" fill="hsl(${hue} 40% 72%)"/>`;
  const label = `${chapter.number !== undefined ? `Chapter ${chapter.number}` : chapter.title}, page ${index + 1}${spread ? " (spread)" : ""}${source ? ` · ${source}` : ""}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fbfaf7"/>${panels}<text x="${w / 2}" y="${h / 2}" text-anchor="middle" font-family="sans-serif" font-size="44" font-weight="700" fill="#222">${label}</text></svg>`;
}
