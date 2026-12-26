// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file and what it imports are part of the first visit's download.

/** A provider and a sync run picked in the page's search (?tab=providers&provider=…&sync=…). */
export interface ProvidersSearch {
  provider?: string;
  sync?: string;
}

export function providersSearch(search: Record<string, unknown>): ProvidersSearch {
  const out: ProvidersSearch = {};
  if (typeof search.provider === "string" && search.provider) out.provider = search.provider;
  if (typeof search.sync === "string" && search.sync) out.sync = search.sync;
  return out;
}
