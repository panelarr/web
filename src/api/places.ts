// SPDX-License-Identifier: GPL-3.0-or-later

// Where the user last was in each chapter. One rule: the newest place the user reached wins. It is
// learnt from four sides (reading here, the answers to saves, events and marks, page lists), and all
// of them meet here; the reader opens at `lastPlace` and saves through `notePlace` and `savePlace`.
//
// A page list has a place too, but it is kept (see MANUAL in events.ts) and may be older than the
// reading done since.
//
// A save that failed waits in this tab, and `askPlaces` is its only way out: it is sent once the
// server has said whose session this is and where the chapter stands now, or not at all.
//
// When the page is built anew for another person (person.ts), what isn't saved is set aside in the
// tab's storage, under its user's ID, and taken back when that user is here again.
//
// One save of a chapter is on its way at a time, so an older page can't arrive after a newer one.
// Only a tab about to be gone sends past that.
import type { QueryClient } from "@tanstack/react-query";
import { $api, api, CSRF_COOKIE, CSRF_HEADER, readCookie } from "./client";
import { isApiError } from "./errors";
import { PAGE_LIST } from "./page-lists";
import { beforeReload } from "./person";
import type { components } from "./schema.gen";

type Progress = components["schemas"]["ChapterProgress"];
type ChapterPages = components["schemas"]["ChapterPages"];

interface Place extends Progress {
  workId: string;
  /** Read here and not saved: just now, on its way to the server, or after that failed. */
  unsaved?: "fresh" | "sending" | "waiting" | undefined;
  /** When it was read here. */
  readAt?: number | undefined;
  /** Read while a save was on its way: a closing tab sends it a while longer (`HELD_MS`). */
  held?: boolean | undefined;
  /** The server had a place here when last heard of. If it has none now, the chapter was marked unread since. */
  onServer?: boolean | undefined;
}

/** One user's places in this tab, by chapter. They outlast a session that ended, for when that user is back. */
interface Account {
  userId: string;
  places: Map<string, Place>;
  /** The CSRF token of the session known to be this user's. */
  session: string | undefined;
  /** The save on its way, by chapter: settles when it's answered or given up. */
  sending: Map<string, Promise<void>>;
  /** What waits for that save, by chapter. One is enough: it takes the newest page. */
  waiters: Map<string, Promise<void>>;
  /**
   * Pages sent whose answer hasn't come, by chapter: the server may have them all the same. Each
   * with when it was given up, by this device's clock; `Infinity` while it's on its way.
   */
  unheard: Map<string, Map<number, number>>;
}
const accounts = new WeakMap<QueryClient, Map<string, Account>>();
/** Those of the app's one query client. */
let open: Map<string, Account> | undefined;

/** The tab's storage key for what a user hadn't saved when somebody else took over the page. */
const ASIDE = "panelarr-waiting:";

beforeReload.add(() => {
  for (const { userId, places } of open?.values() ?? []) {
    const unsaved = [...places.values()].filter((place) => place.unsaved);
    if (!userId || unsaved.length === 0) continue;
    try {
      sessionStorage.setItem(ASIDE + userId, JSON.stringify(unsaved));
    } catch {
      // Storage blocked or full: the chapter then opens at the last place the server has.
    }
  }
});

/** What was set aside for a user, once. It all waits: the server is asked before any of it is sent. */
function takeBack(userId: string): [string, Place][] {
  try {
    const kept = JSON.parse(sessionStorage.getItem(ASIDE + userId) ?? "[]") as Place[];
    sessionStorage.removeItem(ASIDE + userId);
    return kept.map((place) => [place.chapter_id, { ...place, unsaved: "waiting", held: false }]);
  } catch {
    return [];
  }
}

/** For this long a page counts as being read right now, and an answer as what the server says now. */
const MOMENT_MS = 30_000;
/** An answer that takes longer is given up, or the saves after it would wait on it. */
const ANSWER_MS = MOMENT_MS;
/** A page held behind another save still goes out with a closing tab for this long after it was read. */
const HELD_MS = 120_000;
/** A save waits this long at most, and only the newest so many do. */
const WAIT_MS = 7 * 86_400_000;
const WAITING = 50;

/** Saves sent whose event hasn't come back: `chapter:page`. That event is no news. */
const echoes: string[] = [];
/** The latest question about each work: an answer to an earlier one is out of date. */
const asked = new Map<string, number>();

const time = (place: Progress) => Date.parse(place.updated_at);
/** Just later than what's known: enough to beat it, and nothing the server says later. */
const justAfter = (known: Progress | undefined) => new Date((known ? time(known) : 0) + 1).toISOString();
const isUnsent = (place: Place | undefined) => place?.unsaved === "fresh" || place?.unsaved === "waiting";

/** The places of the user this tab was opened by. */
function account(client: QueryClient): Account {
  const me = client.getQueryData<components["schemas"]["Me"]>($api.queryOptions("get", "/me").queryKey);
  const userId = me?.user.id ?? "";
  const all = accounts.get(client) ?? new Map<string, Account>();
  accounts.set(client, all);
  open = all;
  const mine = all.get(userId) ?? {
    userId,
    places: new Map<string, Place>(userId ? takeBack(userId) : []),
    session: readCookie(CSRF_COOKIE),
    sending: new Map<string, Promise<void>>(),
    waiters: new Map<string, Promise<void>>(),
    unheard: new Map<string, Map<number, number>>(),
  };
  all.set(userId, mine);
  return mine;
}

/**
 * The server has just said who the user is: this session is theirs. Noted now, not at the first
 * save, by when someone else may have signed in from another tab. If someone did while it was
 * being asked (`askedIn` is the token then), whose session this is isn't known.
 */
export function signedIn(client: QueryClient, askedIn: string | undefined): void {
  const token = readCookie(CSRF_COOKIE);
  account(client).session = token === askedIn ? token : undefined;
}

/** The server understood and said no: asking again won't change it. Not a proxy's error page, nor a session's end. */
function isFinal(error: unknown): boolean {
  if (!isApiError(error) || !error.problem || error.code === "csrf_failed") return false;
  return [400, 403, 404, 410, 422].includes(error.status);
}

function listsOf(client: QueryClient): ChapterPages[] {
  return client
    .getQueriesData<ChapterPages>({ queryKey: ["get", PAGE_LIST] })
    .flatMap(([, list]) => (list ? [list] : []));
}

/** The newest place known in a chapter. */
export function lastPlace(client: QueryClient, chapterId: string): Progress | undefined {
  let newest: Progress | undefined = account(client).places.get(chapterId);
  for (const { chapter, progress } of listsOf(client)) {
    if (chapter.id === chapterId && progress && (!newest || time(progress) > time(newest))) newest = progress;
  }
  return newest;
}

/** The user moved to this page. It counts from now on; `savePlace` saves it. */
export function notePlace(client: QueryClient, list: ChapterPages, page: number): void {
  const { places, sending } = account(client);
  const pages = list.pages.length;
  const before = lastPlace(client, list.chapter.id);
  const here = places.get(list.chapter.id);
  if (here && here === before && here.page === page && here.pages === pages) return;
  places.set(list.chapter.id, {
    chapter_id: list.chapter.id,
    workId: list.work_id,
    page,
    pages,
    // As the server has it: a read chapter stays read.
    completed: page >= pages - 1 || !!before?.completed,
    // Later than anything known, even where this device's clock runs behind the server's.
    updated_at: new Date(Math.max(Date.now(), before ? time(before) + 1 : 0)).toISOString(),
    unsaved: "fresh",
    readAt: Date.now(),
    held: sending.has(list.chapter.id),
    // What's known from a page list came from the server.
    onServer: before === here ? here?.onServer : true,
  });
}

/**
 * Saves a chapter's place, if it isn't saved. The page being read right now goes out directly. Any
 * other may be out of date, so the server is asked first; with no time for that (`closing`: the
 * tab may be gone in a moment), it goes on waiting. A page only held back behind another save
 * goes out then all the same for a short while, as it would be lost with the tab; not much longer,
 * as the server takes it over whatever another device saved meanwhile.
 *
 * While a save of the chapter is on its way this one waits for it, unless the tab is closing.
 */
export async function savePlace(client: QueryClient, chapterId: string, closing = false): Promise<void> {
  const mine = account(client);
  const place = mine.places.get(chapterId);
  if (!place || !isUnsent(place)) return;
  const before = mine.sending.get(chapterId);
  if (before && !closing) {
    let waiter = mine.waiters.get(chapterId);
    if (!waiter) {
      waiter = unlessClosing(before).then((gone) => {
        mine.waiters.delete(chapterId);
        return savePlace(client, chapterId, gone);
      });
      mine.waiters.set(chapterId, waiter);
    }
    return waiter;
  }
  // By the clock that goes on while the device sleeps. One set back says nothing of a held page's age.
  const age = Date.now() - (place.readAt ?? 0);
  const reading = place.unsaved === "fresh" && age < MOMENT_MS && !(place.held && age < 0);
  const held = closing && place.held && age >= 0 && age < HELD_MS && lastPlace(client, chapterId) === place;
  // Another token: someone signed in since, in another tab. Who it is has to be asked, too.
  if ((reading || held) && readCookie(CSRF_COOKIE) === mine.session) await send(client, mine, place, true);
  else if (!closing) await askPlaces(client, place.workId);
}

/** Waits for a save; true if the tab may be gone before it's answered. */
async function unlessClosing(save: Promise<void>): Promise<boolean> {
  const listening = new AbortController();
  const closing = new Promise<boolean>((resolve) => {
    const { signal } = listening;
    window.addEventListener("pagehide", () => resolve(true), { signal });
    document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && resolve(true), {
      signal,
    });
  });
  try {
    return await Promise.race([save.then(() => false), closing]);
  } finally {
    listening.abort();
  }
}

/** Sends a place, in its user's session only. One that doesn't get through waits. */
async function send(client: QueryClient, mine: Account, place: Place, keepalive = false): Promise<void> {
  const { chapter_id: chapterId, page, pages } = place;
  if (pages === undefined) return;
  const sent: Place = { ...place, unsaved: "sending", held: false };
  mine.places.set(chapterId, sent);
  const echo = `${chapterId}:${page}`;
  echoes.push(echo);
  let answered = () => {};
  const save = new Promise<void>((resolve) => {
    answered = resolve;
  });
  mine.sending.set(chapterId, save);
  // Before anything else is awaited: the next save goes out once this one's answer is taken in.
  const done = () => {
    if (mine.sending.get(chapterId) === save) mine.sending.delete(chapterId);
    answered();
  };
  const unheard = mine.unheard.get(chapterId) ?? new Map<number, number>();
  mine.unheard.set(chapterId, unheard.set(page, Number.POSITIVE_INFINITY));
  const sentAt = Date.now();
  try {
    const { data } = await api.PUT("/chapters/{chapter_id}/progress", {
      params: { path: { chapter_id: chapterId } },
      body: { page, pages },
      keepalive,
      signal: AbortSignal.timeout(ANSWER_MS),
      // The server takes a token in its own session only, so this can't land in another's, even if
      // someone signs in while it's on its way.
      ...(mine.session ? { headers: { [CSRF_HEADER]: mine.session } } : {}),
    });
    mine.unheard.delete(chapterId);
    const now = mine.places.get(chapterId);
    // Under the ID it was read by: a chapter joined with another answers with its new one.
    if (data && now === sent)
      mine.places.set(chapterId, { ...data, chapter_id: chapterId, workId: sent.workId, onServer: true });
    // Read on meanwhile, which is later than this save by the server's clock too.
    else if (data && now?.unsaved) {
      const later = { updated_at: time(now) > time(data) ? now.updated_at : justAfter(data), onServer: true };
      // A page on its way already is changed in place, so its own save still knows it. Any other is
      // replaced: a question asked before this answer must see that the place changed.
      if (now.unsaved === "sending") Object.assign(now, later);
      else mine.places.set(chapterId, { ...now, ...later });
    }
    done();
    await client.invalidateQueries({
      predicate: (q) => q.queryKey[1] === "/works/{work_id}/progress" || q.queryKey[1] === "/me/history",
    });
  } catch (error) {
    const at = echoes.indexOf(echo);
    if (at >= 0) echoes.splice(at, 1);
    // The server's own refusal: it didn't take the page.
    if (isApiError(error) && error.problem && error.status < 500) unheard.delete(page);
    // Not later than the limit, also where a sleeping device gave up long after it.
    else unheard.set(page, Math.min(Date.now(), sentAt + ANSWER_MS));
    if (mine.places.get(chapterId) === sent) {
      if (isFinal(error)) mine.places.delete(chapterId);
      else mine.places.set(chapterId, { ...sent, unsaved: "waiting" });
      dropOld(mine);
    }
    done();
  }
}

/** Nothing waits for good. */
function dropOld({ places }: Account): void {
  [...places.values()]
    .filter(isUnsent)
    .sort((a, b) => (b.readAt ?? 0) - (a.readAt ?? 0))
    .forEach((place, i) => {
      if (i >= WAITING || Date.now() - (place.readAt ?? 0) > WAIT_MS) places.delete(place.chapter_id);
    });
}

/** There is news of the work: no page held back in it goes over that unasked. */
function unhold(mine: Account, workId: string): void {
  for (const place of mine.places.values()) if (place.workId === workId) place.held = false;
}

/** What a request answered, or why it didn't. */
const outcome = <T>(request: Promise<{ data?: T; response: Response }>) =>
  request.then(
    ({ data, response }) => ({ data, response, error: undefined }),
    (error: unknown) => ({ data: undefined, response: undefined, error }),
  );

/**
 * Asks the server for a work's places and settles each one known here: the server's is taken, except
 * where the user has read on here since, which is saved now. Asked when a chapter opens (a mark or a
 * save elsewhere may have gone unheard), when an event tells of one, and for every save that waits.
 *
 * Whatever isn't certain leaves a waiting save as it is: no answer, a late one, another user's session.
 */
export async function askPlaces(client: QueryClient, workId: string): Promise<void> {
  const mine = account(client);
  dropOld(mine);
  const turn = (asked.get(workId) ?? 0) + 1;
  asked.set(workId, turn);
  const began = Date.now();
  const known = new Map<string, Place | undefined>();
  for (const list of listsOf(client))
    if (list.work_id === workId) known.set(list.chapter.id, mine.places.get(list.chapter.id));
  for (const place of mine.places.values()) if (place.workId === workId) known.set(place.chapter_id, place);
  const unsent = [...known.values()].filter((place) => place !== undefined && isUnsent(place)) as Place[];
  // Saved as far as is known. If the server doesn't name such a chapter, it may only have a new ID.
  const saved = [...known].filter(
    ([id, place]) => !place?.unsaved && place?.onServer !== false && lastPlace(client, id),
  );

  // Read before asking: if it's still the same after the answers, they are all of one session.
  const session = readCookie(CSRF_COOKIE);
  const [answer, me] = await Promise.all([
    // Answered or not, that is news at once: a closing tab may not wait for the rest, nor is an
    // answer that comes to nothing here any less true.
    outcome(api.GET("/works/{work_id}/progress", { params: { path: { work_id: workId } } })).finally(() =>
      unhold(mine, workId),
    ),
    unsent.length > 0 ? outcome(api.GET("/me")) : undefined,
  ]);
  // When the places were answered, by this device's clock and by the server's.
  const answeredAt = Date.now();
  const serverNow = Date.parse(answer.response?.headers.get("date") ?? "");
  if (me && me.data?.user.id !== mine.userId) return;
  const theirs = new Map((answer.data?.chapters ?? []).map((progress) => [progress.chapter_id, progress]));
  // A chapter the server doesn't name was marked unread, or never read there, or joined with another
  // chapter: then it has a new ID, which its old one still finds.
  const found = new Map<string, Awaited<ReturnType<typeof findChapter>>>();
  if (answer.data)
    await Promise.all(
      [...unsent.map((place) => place.chapter_id), ...saved.map(([id]) => id)]
        .filter((id) => !theirs.has(id))
        .map(async (id) => found.set(id, await findChapter(workId, id))),
    );
  if (account(client) !== mine || asked.get(workId) !== turn || Date.now() - began > MOMENT_MS) return;
  if (me) {
    if (!session || readCookie(CSRF_COOKIE) !== session) return;
    mine.session = session;
  }
  if (!answer.data) {
    // The work is gone, or not for this user any more.
    if (isFinal(answer.error))
      for (const place of unsent) if (mine.places.get(place.chapter_id) === place) mine.places.delete(place.chapter_id);
    return;
  }
  for (const [oldId, before] of known) {
    // Changed since the question: that is newer than this answer.
    if (mine.places.get(oldId) !== before || before?.unsaved === "sending") continue;
    let chapterId = oldId;
    let place = before;
    const now = found.get(oldId);
    if (now?.error) {
      if (isFinal(now.error)) mine.places.delete(oldId);
      continue;
    }
    if (now?.data && now.data !== oldId && !isUnsent(before)) {
      // Kept under the ID it was read by, which an old address still opens.
      const moved = theirs.get(now.data);
      if (moved) mine.places.set(oldId, { ...moved, chapter_id: oldId, workId, onServer: true });
      else setMark(client, workId, oldId, false);
      continue;
    }
    if (before && now?.data && now.data !== oldId) {
      chapterId = now.data;
      mine.places.delete(oldId);
      const there = mine.places.get(chapterId);
      if (there && time(there) >= time(before)) continue;
      place = { ...before, chapter_id: chapterId };
      mine.places.set(chapterId, place);
    }
    const server = theirs.get(chapterId);
    // A page sent from here, not answered for: the server dates it when it takes it, which may be
    // after the user read on. It is no news. But it was taken before the save was given up, or
    // just after, so a place saved later is another device's. The two clocks may differ, so they
    // aren't compared: how long ago the server saved it (its clock only) must be no less than how
    // long ago the save was given up (this device's only). Without the server's date, it isn't ours.
    const givenUp = server && mine.unheard.get(chapterId)?.get(server.page);
    const ours =
      !!server &&
      server.page !== place?.page &&
      givenUp !== undefined &&
      serverNow - time(server) >= answeredAt - givenUp - MOMENT_MS;
    const newer = server ? !ours && time(server) > time(place ?? server) : place?.onServer;
    if (place && isUnsent(place) && !newer) {
      if (mine.sending.has(chapterId)) void savePlace(client, chapterId);
      else void send(client, mine, place);
    } else if (server) mine.places.set(chapterId, { ...server, workId, onServer: true });
    // The server has none (any more): it was marked unread.
    else if (lastPlace(client, chapterId)) setMark(client, workId, chapterId, false);
  }
}

/** A chapter's ID as it is now. */
async function findChapter(workId: string, chapterId: string) {
  const { data, error } = await outcome(
    api.GET("/works/{work_id}/chapters/{chapter_id}", {
      params: { path: { work_id: workId, chapter_id: chapterId } },
    }),
  );
  return { data: data?.chapter.id, error };
}

/** Settles what is still unsaved: the connection is back, or the same user is. */
export function sendWaiting(client: QueryClient): void {
  const works = new Set([...account(client).places.values()].filter(isUnsent).map((place) => place.workId));
  for (const workId of works) void askPlaces(client, workId);
}

/** Two works became one (the `work.joined` event): what was read in the one that went belongs to the other. */
export function joinedPlaces(client: QueryClient, from: string, into: string): void {
  const moved = [...account(client).places.values()].filter((place) => place.workId === from);
  for (const place of moved) place.workId = into;
  if (moved.some(isUnsent)) void askPlaces(client, into);
}

function setMark(client: QueryClient, workId: string, chapterId: string, read: boolean): void {
  const updated_at = justAfter(lastPlace(client, chapterId));
  const mark = { chapter_id: chapterId, workId, page: 0, completed: read, updated_at, onServer: read };
  account(client).places.set(chapterId, mark);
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
  const mine = account(client);
  const { places } = mine;
  if (chapterId && page !== undefined) {
    const echo = echoes.indexOf(`${chapterId}:${page}`);
    if (echo >= 0) {
      echoes.splice(echo, 1);
      return;
    }
  }
  // From elsewhere. Not only for the chapter named: a mark names none, and a joined chapter a new ID.
  unhold(mine, workId);
  if (chapterId && page !== undefined) {
    const last = lastPlace(client, chapterId);
    if (last?.page === page && last.completed === !!event.completed) return;
    // Known at once, for a chapter opened again before the answer. What was read here and isn't saved
    // is weighed against the answer instead, which says when the other was read.
    if (last && !places.get(chapterId)?.unsaved) {
      const updated_at = justAfter(last);
      places.set(chapterId, {
        chapter_id: chapterId,
        workId,
        page,
        completed: !!event.completed,
        updated_at,
        onServer: true,
      });
    }
  }
  if ([...listsOf(client).map((l) => l.work_id), ...[...places.values()].map((p) => p.workId)].includes(workId))
    void askPlaces(client, workId);
}
