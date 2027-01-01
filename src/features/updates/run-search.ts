// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file is part of the first visit's download.

import type { components } from "@/api/schema.gen";

export type ItemFilter = components["schemas"]["UpdateRunItemState"];

export interface RunSearch {
  state?: ItemFilter;
}

const STATES: readonly string[] = ["queued", "checking", "waiting", "done", "failed", "skipped", "cancelled"];

export function runSearch(search: Record<string, unknown>): RunSearch {
  return STATES.includes(search.state as string) ? { state: search.state as ItemFilter } : {};
}
