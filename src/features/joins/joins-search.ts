// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file is part of the first visit's download.

export const JOIN_STATES = ["open", "safe", "held", "queued", "apart", "joined"] as const;
export type JoinState = (typeof JOIN_STATES)[number];

/** Which pairs the joins page lists (?tab=joins&state=…). */
export interface JoinsSearch {
  /** Everything still to decide or waiting, unless set. */
  state?: Exclude<JoinState, "open">;
}

export function joinsSearch(search: Record<string, unknown>): JoinsSearch {
  const state = JOIN_STATES.find((s) => s === search.state);
  return state && state !== "open" ? { state } : {};
}
