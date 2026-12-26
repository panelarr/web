// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file and what it imports are part of the first visit's download.

/** The list's filters and an open pair, in the page's search (?tab=duplicates&…). */
export interface DuplicatesSearch {
  /** Open (to review) unless set. */
  show?: "confirmed" | "dismissed";
  /** In percent, 0–100. */
  min?: number;
  judged?: true;
  pair?: number;
}

export function duplicatesSearch(search: Record<string, unknown>): DuplicatesSearch {
  const out: DuplicatesSearch = {};
  if (search.show === "confirmed" || search.show === "dismissed") out.show = search.show;
  const min = Number(search.min);
  if (Number.isInteger(min) && min > 0 && min <= 100) out.min = min;
  if (search.judged === true || search.judged === "true") out.judged = true;
  const pair = Number(search.pair);
  if (Number.isInteger(pair) && pair > 0) out.pair = pair;
  return out;
}
