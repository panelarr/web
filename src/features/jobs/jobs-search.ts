// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file and what it imports are part of the first visit's download.

import { RUN_STATUS, type RunStatus } from "./jobs";

export const RUN_STATUSES = Object.keys(RUN_STATUS) as RunStatus[];

/** A job and a run picked in a host page's search (a tab's own pages: ?job=…&run=…&status=…). */
export interface JobsSearch {
  job?: string;
  run?: string;
  status?: RunStatus;
}

export function jobsSearch(search: Record<string, unknown>): JobsSearch {
  const out: JobsSearch = {};
  if (typeof search.job === "string" && search.job) out.job = search.job;
  if (out.job && typeof search.run === "string" && search.run) out.run = search.run;
  if (RUN_STATUSES.includes(search.status as RunStatus)) out.status = search.status as RunStatus;
  return out;
}
