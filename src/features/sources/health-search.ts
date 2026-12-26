// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file and what it imports are part of the first visit's download.

export interface SourcesHealthSearch {
  q?: string;
  /** Only failing sources, or only those with scheduled checks off. */
  health?: "failing" | "off";
  /** Also the sources that aren't there now (language off, or gone from the plugin). */
  hidden?: true;
}

export function sourcesHealthSearch(search: Record<string, unknown>): SourcesHealthSearch {
  const out: SourcesHealthSearch = {};
  if (typeof search.q === "string" && search.q) out.q = search.q;
  if (search.health === "failing" || search.health === "off") out.health = search.health;
  if (search.hidden === true || search.hidden === "true") out.hidden = true;
  return out;
}
