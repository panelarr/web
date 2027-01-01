// SPDX-License-Identifier: GPL-3.0-or-later

// The order of a work's sources, which the server keeps as one priority per series. A change is
// kept as what was done ("this one before that one"), applied to the order read just before
// writing, so that a change made elsewhere meanwhile is built on rather than written over.

import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { refreshPageLists } from "@/api/page-lists";
import type { components } from "@/api/schema.gen";

type Work = components["schemas"]["Work"];

export interface Ranked {
  id: string;
  priority: number;
  source: components["schemas"]["SourceInfo"];
}

/** The work's attached series, the one used first at the top (as the server sorts them). */
export function ranked(work: Work): Ranked[] {
  return work.sources
    .flatMap(({ source, attached }) => (attached ? [{ id: attached.id, priority: attached.priority, source }] : []))
    .sort((a, b) => b.priority - a.priority || (a.source.id < b.source.id ? -1 : 1));
}

/** Whether the series is above every other one. */
export function isFirst(list: readonly Ranked[], id: string): boolean {
  return list[0]?.id === id && list[0].priority !== list[1]?.priority;
}

export type Move = { id: string } & ({ first: true } | { before: string | null } | { after: string });

/** The order after a move; undefined when what it names isn't there any more. */
export function applyMove(ids: readonly string[], move: Move): string[] | undefined {
  if (!ids.includes(move.id)) return undefined;
  const rest = ids.filter((id) => id !== move.id);
  let at = 0;
  if ("after" in move) at = rest.indexOf(move.after) + 1 || -1;
  else if ("before" in move) at = move.before === null ? rest.length : rest.indexOf(move.before);
  if (at < 0) return undefined;
  rest.splice(at, 0, move.id);
  return rest;
}

const MAX = 1000;
const STEP = 10;

/**
 * Priorities for an order, given what each has now: strictly falling, changing as few as
 * possible. None goes below 0, a new series' priority, so that one attached later never starts
 * above another: it is equal to the last one when that one is at 0 too.
 */
export function prioritiesFor(current: readonly number[]): number[] {
  const n = current.length;
  // The longest run of priorities that can stay, with room for the others between and around.
  const length: number[] = [];
  const previous: number[] = [];
  let end = -1;
  current.forEach((value, i) => {
    length[i] = 0;
    previous[i] = -1;
    if (value > MAX - i || value < n - 1 - i) return;
    length[i] = 1;
    for (let j = 0; j < i; j++) {
      const fits = (current[j] as number) - value >= i - j && (length[j] as number) > 0;
      if (fits && (length[j] as number) + 1 > (length[i] as number)) {
        length[i] = (length[j] as number) + 1;
        previous[i] = j;
      }
    }
    if (end < 0 || (length[i] as number) > (length[end] as number)) end = i;
  });
  const kept: number[] = [];
  for (let i = end; i >= 0; i = previous[i] as number) kept.unshift(i);
  if (kept.length === 0) return current.map((_, i) => (n - 1 - i) * STEP);
  const out = [...current];
  const first = kept[0] as number;
  const top = current[first] as number;
  const up = Math.min(STEP, Math.floor((MAX - top) / Math.max(1, first)));
  for (let i = 0; i < first; i++) out[i] = top + up * (first - i);
  const last = kept[kept.length - 1] as number;
  const bottom = current[last] as number;
  const down = Math.min(STEP, Math.floor(bottom / Math.max(1, n - 1 - last)));
  for (let i = last + 1; i < n; i++) out[i] = bottom - down * (i - last);
  for (let k = 1; k < kept.length; k++) {
    const a = kept[k - 1] as number;
    const b = kept[k] as number;
    const step = ((current[a] as number) - (current[b] as number)) / (b - a);
    for (let i = a + 1; i < b; i++) out[i] = Math.round((current[a] as number) - step * (i - a));
  }
  return out;
}

export interface Change {
  id: string;
  from: number;
  to: number;
}

/** The order changed under the person in a way their change can't be applied to. */
export class OrderChanged extends Error {
  constructor() {
    super("The sources changed meanwhile.");
  }
}

const chains = new Map<string, Promise<unknown>>();

/** One save at a time per work: across tabs where the browser can (secure contexts only). */
function locked<T>(workId: string, run: () => Promise<T>): Promise<T> {
  if (navigator.locks) {
    return navigator.locks.request(`panelarr-source-order:${workId}`, run) as Promise<T>;
  }
  const next = (chains.get(workId) ?? Promise.resolve()).then(run, run);
  chains.set(
    workId,
    next.catch(() => undefined),
  );
  return next;
}

async function read(workId: string): Promise<Ranked[]> {
  const { data } = await api.GET("/works/{work_id}", { params: { path: { work_id: workId } } });
  if (!data) throw new OrderChanged();
  return ranked(data);
}

async function write(workId: string, changes: readonly Change[]): Promise<void> {
  const put = (id: string, priority: number) =>
    api.PATCH("/works/{work_id}/series/{series_id}", {
      params: { path: { work_id: workId, series_id: id } },
      body: { priority },
    });
  const tried: Change[] = [];
  try {
    for (const change of changes) {
      // Listed before it's sent: one whose answer got lost may have been saved.
      tried.push(change);
      await put(change.id, change.to);
    }
  } catch (error) {
    // Put back as far as it goes; what the order is then is read from the server again.
    await Promise.allSettled(tried.map((c) => put(c.id, c.from)));
    throw error;
  }
}

/**
 * Saves a move and says what every series had and has now; nothing when the order already is so.
 * Only those that differ are written.
 */
export function saveMove(workId: string, move: Move): Promise<Change[]> {
  return locked(workId, async () => {
    const list = await read(workId);
    const ids = applyMove(
      list.map((s) => s.id),
      move,
    );
    if (!ids) throw new OrderChanged();
    const from = ids.map((id) => list.find((s) => s.id === id)?.priority ?? 0);
    const tied = from.some((value, i) => i > 0 && value === from[i - 1]);
    // Nothing moved and nothing to tell apart: nothing to write.
    if (!tied && ids.every((id, i) => id === list[i]?.id)) return [];
    const to = prioritiesFor(from);
    const all = ids.map((id, i) => ({ id, from: from[i] as number, to: to[i] as number }));
    const changes = all.filter((c) => c.from !== c.to);
    await write(workId, changes);
    return changes.length > 0 ? all : [];
  });
}

/** Puts back what a save wrote, unless any of the order was changed again since. */
export function undoChanges(workId: string, changes: readonly Change[]): Promise<void> {
  return locked(workId, async () => {
    const list = await read(workId);
    if (changes.some((c) => list.find((s) => s.id === c.id)?.priority !== c.to)) throw new OrderChanged();
    await write(
      workId,
      changes.filter((c) => c.from !== c.to).map((c) => ({ id: c.id, from: c.to, to: c.from })),
    );
  });
}

/** Everything that shows which copy is read, or the order itself. */
export async function refreshOrder(client: QueryClient, workId: string): Promise<void> {
  refreshPageLists(client, workId);
  void client.invalidateQueries({ queryKey: ["library-index"] });
  await client.invalidateQueries({
    predicate: (q) => typeof q.queryKey[1] === "string" && q.queryKey[1].startsWith("/works"),
  });
}
