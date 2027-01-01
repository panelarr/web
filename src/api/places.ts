// SPDX-License-Identifier: GPL-3.0-or-later

// Where the user last was in each chapter. One rule: the newest place the user reached wins. It is
// learnt from four sides (reading here, the answers to saves, events and marks, page lists), and all
// of them meet here; the reader opens at `lastPlace` and saves through `notePlace` and `sendPlace`.
//
// A page list has a place too, but it is kept (see MANUAL in events.ts) and may be older than the
// reading done since. A place that isn't saved yet is also kept in the browser, so that neither
// leaving the chapter nor closing the app loses it: `askPlaces` sends it later, unless the server
// has a newer one by then.
import type { QueryClient } from "@tanstack/react-query";
import { $api, api } from "./client";
import { isApiError } from "./errors";
import { PAGE_LIST } from "./page-lists";
import type { components } from "./schema.gen";

type Progress = components["schemas"]["ChapterProgress"];
type ChapterPages = components["schemas"]["ChapterPages"];

interface Place extends Progress {
  workId: string;
  /** Read here and not saved yet, or on its way to the server. */
  unsaved?: "waiting" | "sending" | undefined;
  /** The server had a place here when last heard of. If it has none now, the chapter was marked unread since. */
  onServer?: boolean | undefined;
}

const PLACE = "reader-place";
const placeKey = (chapterId: string) => [PLACE, chapterId];

/** Saves sent whose event hasn't come back: `chapter:page`. That event is no news. */
const echoes: string[] = [];
/** The latest question about each work: an answer to an earlier one is out of date. */
const asked = new Map<string, number>();

const time = (place: Progress) => Date.parse(place.updated_at);
/** Just later than what's known: enough to beat it, and nothing the server says later. */
const justAfter = (known: Progress | undefined) => new Date((known ? time(known) : 0) + 1).toISOString();

/** Where this browser keeps the signed-in user's unsaved places, one entry per chapter. */
function shelf(client: QueryClient): string | undefined {
  const me = client.getQueryData<components["schemas"]["Me"]>($api.queryOptions("get", "/me").queryKey);
  return me && `panelarr-unsaved-place:${me.user.id}:`;
}

function setPlace(client: QueryClient, place: Place): void {
  client.setQueryDefaults([PLACE], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData<Place>(placeKey(place.chapter_id), place);
  const prefix = shelf(client);
  if (!prefix) return;
  try {
    if (place.unsaved) localStorage.setItem(prefix + place.chapter_id, JSON.stringify(place));
    else localStorage.removeItem(prefix + place.chapter_id);
  } catch {
    // No room, or not allowed: it's still known until the app closes.
  }
}

function placeOf(client: QueryClient, chapterId: string): Place | undefined {
  const here = client.getQueryData<Place>(placeKey(chapterId));
  const prefix = shelf(client);
  if (here || !prefix) return here;
  try {
    const kept = JSON.parse(localStorage.getItem(prefix + chapterId) ?? "null") as Place | null;
    if (!kept) return undefined;
    setPlace(client, { ...kept, unsaved: "waiting" });
  } catch {
    return undefined;
  }
  return client.getQueryData<Place>(placeKey(chapterId));
}

function listsOf(client: QueryClient): ChapterPages[] {
  return client
    .getQueriesData<ChapterPages>({ queryKey: ["get", PAGE_LIST] })
    .flatMap(([, list]) => (list ? [list] : []));
}

/** The newest place known in a chapter. */
export function lastPlace(client: QueryClient, chapterId: string): Progress | undefined {
  let newest: Progress | undefined = placeOf(client, chapterId);
  for (const { chapter, progress } of listsOf(client)) {
    if (chapter.id === chapterId && progress && (!newest || time(progress) > time(newest))) newest = progress;
  }
  return newest;
}

/** The user moved to this page. It counts from now on; `sendPlace` saves it. */
export function notePlace(client: QueryClient, list: ChapterPages, page: number): void {
  const pages = list.pages.length;
  const before = lastPlace(client, list.chapter.id);
  const here = placeOf(client, list.chapter.id);
  if (here && here === before && here.page === page && here.pages === pages) return;
  setPlace(client, {
    chapter_id: list.chapter.id,
    workId: list.work_id,
    page,
    pages,
    // As the server has it: a read chapter stays read.
    completed: page >= pages - 1 || !!before?.completed,
    // Later than anything known, even where this device's clock runs behind the server's.
    updated_at: new Date(Math.max(Date.now(), before ? time(before) + 1 : 0)).toISOString(),
    unsaved: "waiting",
    // What's known from a page list came from the server.
    onServer: before === here ? here?.onServer : true,
  });
}

/** Saves a chapter's place, if it isn't saved. One that doesn't get through goes on waiting. */
export async function sendPlace(client: QueryClient, chapterId: string, keepalive = false): Promise<void> {
  const sent = placeOf(client, chapterId);
  if (sent?.unsaved !== "waiting" || sent.pages === undefined) return;
  setPlace(client, { ...sent, unsaved: "sending" });
  const echo = `${chapterId}:${sent.page}`;
  echoes.push(echo);
  /** The place now, and whether it's still the one sent. */
  const now = () => {
    const place = placeOf(client, chapterId);
    return { place, same: !!place?.unsaved && place.page === sent.page && place.pages === sent.pages };
  };
  try {
    const { data } = await api.PUT("/chapters/{chapter_id}/progress", {
      params: { path: { chapter_id: chapterId } },
      body: { page: sent.page, pages: sent.pages },
      keepalive,
    });
    const { place, same } = now();
    // Under the ID it was read by: a chapter joined with another answers with its new one.
    if (data && place && same)
      setPlace(client, { ...data, chapter_id: chapterId, workId: place.workId, onServer: true });
    // Read on meanwhile, which is later than this save by the server's clock too.
    else if (data && place?.unsaved) {
      const updated_at = time(place) > time(data) ? place.updated_at : justAfter(data);
      setPlace(client, { ...place, updated_at, onServer: true });
    }
    await client.invalidateQueries({
      predicate: (q) => q.queryKey[1] === "/works/{work_id}/progress" || q.queryKey[1] === "/me/history",
    });
  } catch (error) {
    const at = echoes.indexOf(echo);
    if (at >= 0) echoes.splice(at, 1);
    const { place, same } = now();
    if (!place || !same) return;
    // A chapter that's gone has no place to keep; anything else may pass.
    const gone = isApiError(error) && error.status === 404;
    setPlace(client, { ...place, unsaved: gone ? undefined : "waiting" });
  }
}

/**
 * Asks the server for a work's places and settles each one known here: the server's is taken, except
 * where the user has read on here since, which is saved now. Asked when a chapter opens (a mark or a
 * save elsewhere may have gone unheard) and when an event tells of one.
 */
export async function askPlaces(client: QueryClient, workId: string): Promise<void> {
  const turn = (asked.get(workId) ?? 0) + 1;
  asked.set(workId, turn);
  const lists = listsOf(client).filter((list) => list.work_id === workId);
  const known = new Map(lists.map((list) => [list.chapter.id, placeOf(client, list.chapter.id)]));
  for (const place of allPlaces(client)) if (place.workId === workId) known.set(place.chapter_id, place);
  const answer = await api.GET("/works/{work_id}/progress", { params: { path: { work_id: workId } } }).catch(() => {});
  if (!answer?.data || asked.get(workId) !== turn) return;
  const theirs = new Map(answer.data.chapters.map((progress) => [progress.chapter_id, progress]));
  for (const [chapterId, before] of known) {
    // Changed since the question: that is newer than this answer.
    if (placeOf(client, chapterId) !== before || before?.unsaved === "sending") continue;
    const server = theirs.get(chapterId);
    const newer = server ? time(server) > time(before ?? server) : before?.onServer;
    if (before?.unsaved && !newer) void sendPlace(client, chapterId);
    else if (server) setPlace(client, { ...server, workId, onServer: true });
    // The server has none (any more): it was marked unread.
    else if (lastPlace(client, chapterId)) setMark(client, workId, chapterId, false);
  }
}

function allPlaces(client: QueryClient): Place[] {
  const prefix = shelf(client);
  // Those kept from before the app was closed come in first.
  try {
    for (const key of prefix ? Object.keys(localStorage) : [])
      if (key.startsWith(prefix ?? "")) placeOf(client, key.slice(prefix?.length));
  } catch {
    // Not allowed: nothing was kept.
  }
  return client.getQueriesData<Place>({ queryKey: [PLACE] }).flatMap(([, place]) => (place ? [place] : []));
}

/** Sends what is still unsaved: the connection is back, or the app was just opened. */
export function sendWaiting(client: QueryClient): void {
  const works = new Set(allPlaces(client).flatMap((place) => (place.unsaved ? [place.workId] : [])));
  for (const workId of works) void askPlaces(client, workId);
}

function setMark(client: QueryClient, workId: string, chapterId: string, read: boolean): void {
  const updated_at = justAfter(lastPlace(client, chapterId));
  setPlace(client, { chapter_id: chapterId, workId, page: 0, completed: read, updated_at, onServer: read });
}

/** The user marked chapters read or unread here. */
export function markPlaces(client: QueryClient, workId: string, chapterIds: string[], read: boolean): void {
  for (const id of chapterIds) if (lastPlace(client, id)) setMark(client, workId, id, read);
}

/** A save or a mark was made, here or on another device (the `progress.synced` event). */
export function syncedPlace(
  client: QueryClient,
  event: { work_id: string; chapter_id?: string; page?: number; completed?: boolean },
): void {
  const { work_id: workId, chapter_id: chapterId, page } = event;
  if (chapterId && page !== undefined) {
    const echo = echoes.indexOf(`${chapterId}:${page}`);
    if (echo >= 0) {
      echoes.splice(echo, 1);
      return;
    }
    const last = lastPlace(client, chapterId);
    if (last?.page === page && last.completed === !!event.completed) return;
    // Known at once, for a chapter opened again before the answer. What was read here and isn't saved
    // is weighed against the answer instead, which says when the other was read.
    if (last && !placeOf(client, chapterId)?.unsaved) {
      const updated_at = justAfter(last);
      setPlace(client, {
        chapter_id: chapterId,
        workId,
        page,
        completed: !!event.completed,
        updated_at,
        onServer: true,
      });
    }
  }
  if ([...listsOf(client).map((l) => l.work_id), ...allPlaces(client).map((p) => p.workId)].includes(workId))
    void askPlaces(client, workId);
}
