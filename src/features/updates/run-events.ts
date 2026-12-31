// SPDX-License-Identifier: GPL-3.0-or-later

// How `updates.run` events land in the cache. Apart from runs.ts: this is part of the first
// visit's download, as the event stream is.
import type { InfiniteData, Query, QueryClient } from "@tanstack/react-query";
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
  let read = false;
  let listed = false;
  const path = (query: Query) => query.queryKey[1];
  const move = (run: S["UpdateRun"]) => {
    const next = keepEnd(run, { ...run, state: event.state, counts: event.counts });
    ended ||= run.state === "running" && next.state !== "running";
    return next;
  };
  client.setQueriesData<S["UpdateRun"]>({ predicate: (q) => path(q) === "/updates/runs/{run_id}" }, (old) => {
    if (old?.id !== event.run_id) return old;
    read = true;
    return move(old);
  });
  client.setQueriesData<InfiniteData<S["UpdateRunList"]>>({ queryKey: ["update-runs"] }, (old) => {
    if (!old?.pages.some((page) => page.runs.some((run) => run.id === event.run_id))) return old;
    listed = true;
    return {
      ...old,
      pages: old.pages.map((page) => ({
        ...page,
        runs: page.runs.map((run) => (run.id === event.run_id ? move(run) : run)),
      })),
    };
  });
  if (ended) {
    // It just ended: read everything that shows it again.
    void client.invalidateQueries({
      predicate: (q) =>
        path(q) === "/me/updates/status" ||
        path(q) === "/updates/runs/{run_id}" ||
        q.queryKey[0] === "update-runs" ||
        q.queryKey[0] === "updates",
    });
    return;
  }
  // A run this tab hasn't read yet. Events come every second: a reading that is under way is
  // left to finish, or a slow server's answer would never arrive.
  const missing = (q: Query) =>
    (!listed && q.queryKey[0] === "update-runs") || (!read && !listed && path(q) === "/me/updates/status");
  void client.invalidateQueries({ predicate: missing }, { cancelRefetch: false });
}
