// SPDX-License-Identifier: GPL-3.0-or-later

// How `updates.run` events land in the cache. Apart from runs.ts: this is part of the first
// visit's download, as the event stream is.
import type { Query, QueryClient } from "@tanstack/react-query";
import type { components } from "@/api/schema.gen";

type S = components["schemas"];
type State = S["UpdateRun"]["state"];

/**
 * The run as known after `next`. A run that has ended never runs again, whatever an answer or
 * event that arrives late says.
 */
export function keepEnd<T extends { state: State }>(known: T | undefined, next: T): T {
  return known && known.state !== "running" && next.state !== known.state ? known : next;
}

export function applyRunEvent(client: QueryClient, event: S["UpdateRunEvent"]): void {
  let ended = false;
  let known = false;
  const path = (query: Query) => query.queryKey[1];
  client.setQueriesData<S["UpdateRun"]>({ predicate: (q) => path(q) === "/updates/runs/{run_id}" }, (old) => {
    if (old?.id !== event.run_id) return old;
    known = true;
    const next = keepEnd(old, { ...old, state: event.state, counts: event.counts });
    ended ||= old.state === "running" && next.state !== "running";
    return next;
  });
  // A run this tab hasn't read yet, or one that just ended: read the status and the lists again.
  if (!known || ended) {
    void client.invalidateQueries({
      predicate: (q) =>
        path(q) === "/me/updates/status" ||
        q.queryKey[0] === "update-runs" ||
        (ended && (q.queryKey[0] === "updates" || path(q) === "/updates/runs/{run_id}")),
    });
  }
}
