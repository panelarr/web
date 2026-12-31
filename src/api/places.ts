// SPDX-License-Identifier: GPL-3.0-or-later

// Where this tab's reader last was in each chapter. A page list says that too, but it is kept (see
// MANUAL in events.ts) and can be older than the reading done since it was asked for: opened again
// from it, a chapter would start at the old place, and save that over the new one.
import type { Query, QueryClient } from "@tanstack/react-query";
import { PAGE_LIST } from "./page-lists";
import type { components } from "./schema.gen";

type Progress = components["schemas"]["ChapterProgress"];
type ChapterPages = components["schemas"]["ChapterPages"];

interface Place extends Progress {
  workId: string;
  /** The server has it: what it says from then on is at least as new. */
  stored: boolean;
}

const PLACE = "reader-place";
const placeKey = (chapterId: string) => [PLACE, chapterId];

/** The newer of what the page list says and what was read here since. */
export function lastPlace(client: QueryClient, chapterId: string, listed: Progress | undefined): Progress | undefined {
  const here = client.getQueryData<Place>(placeKey(chapterId));
  if (!here) return listed;
  return listed && Date.parse(listed.updated_at) > Date.parse(here.updated_at) ? listed : here;
}

/** The reader is at this page: known here at once, whether or not the save gets through. */
export function notePlace(client: QueryClient, list: ChapterPages, spot: { page: number; pages: number }): void {
  const chapterId = list.chapter.id;
  const before = lastPlace(client, chapterId, list.progress);
  // Held until the next page load or sign-out: a save can wait that long to get through.
  client.setQueryDefaults([PLACE], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData<Place>(placeKey(chapterId), {
    chapter_id: chapterId,
    workId: list.work_id,
    page: spot.page,
    pages: spot.pages,
    // As the server has it: a read chapter stays read.
    completed: spot.page >= spot.pages - 1 || !!before?.completed,
    // Later than anything known, even where this device's clock runs behind the server's.
    updated_at: new Date(Math.max(Date.now(), before ? Date.parse(before.updated_at) + 1 : 0)).toISOString(),
    stored: false,
  });
}

/** The server saved a place: its word for it, unless the reader has moved on meanwhile. */
export function storedPlace(client: QueryClient, saved: Progress): void {
  client.setQueryData<Place>(placeKey(saved.chapter_id), (here) =>
    here && here.page === saved.page && here.pages === saved.pages
      ? { ...saved, workId: here.workId, stored: true }
      : here,
  );
}

/** Forgets the page lists nothing shows that `stale` names, so they're asked for again. */
function dropLists(client: QueryClient, stale: (chapterId: unknown, workId: string | undefined) => boolean): void {
  client.removeQueries({
    predicate: (query: Query) => {
      if (query.queryKey[1] !== PAGE_LIST || query.getObserversCount() > 0) return false;
      const init = query.queryKey[2] as { params: { path: { chapter_id: string } } };
      return stale(init.params.path.chapter_id, (query.state.data as ChapterPages | undefined)?.work_id);
    },
  });
}

/** Chapters were marked read or unread: what was known of them here is over. */
export function forgetPlaces(client: QueryClient, marked: { workId: string } | { chapterIds: string[] }): void {
  const ids = "chapterIds" in marked ? new Set<unknown>(marked.chapterIds) : undefined;
  const work = "workId" in marked ? marked.workId : undefined;
  client.removeQueries({
    queryKey: [PLACE],
    predicate: (query) => (ids ? ids.has(query.queryKey[1]) : (query.state.data as Place).workId === work),
  });
  dropLists(client, (chapterId, workId) => (ids ? ids.has(chapterId) : !workId || workId === work));
}

/** A save or a mark, made here or on another device (the `progress.synced` event). */
export function syncedPlace(
  client: QueryClient,
  event: { work_id: string; chapter_id?: string; page?: number; completed?: boolean },
): void {
  const { chapter_id: chapterId } = event;
  if (!chapterId) {
    forgetPlaces(client, { workId: event.work_id });
    return;
  }
  const here = client.getQueryData<Place>(placeKey(chapterId));
  // Our own save coming back.
  if (here && here.page === event.page && here.completed === event.completed) return;
  // One not saved yet stays, and is weighed against the list by when each was read.
  if (here?.stored) client.removeQueries({ queryKey: placeKey(chapterId) });
  dropLists(client, (id) => id === chapterId);
}
