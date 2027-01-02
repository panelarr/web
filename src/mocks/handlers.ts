// SPDX-License-Identifier: GPL-3.0-or-later

import { delay, HttpResponse, http, sse } from "msw";
import type { EventType } from "@/api/event-types";
import type { components } from "@/api/schema.gen";
import { CATALOG, coverSvg, summary, withinCeiling, withinLimit } from "./catalog";
import { continueChapter, seriesChapters, unifiedChapters } from "./chapters";
import { health, sources as sourceFixtures, systemInfo } from "./data";
import { commit, csrfToken, currentUser, db, type MockInvite, newId, ownsSession, syncSessionCookie } from "./db";
import { downloadItem, queueDownload } from "./downloads";
import { initialDuplicates, judgeTest } from "./duplicates";
import {
  entryMatchView,
  entryState,
  isRefusal,
  previewEntry,
  type Refusal,
  rejectEntry,
  setEntry,
  takeBack,
  waitingMatches,
} from "./entry-matches";
import { emit, endStreams, onMockEvent, onStreamsEnd } from "./events";
import { compile, ExpressionError, expressionFault, expressionRefused } from "./expressions";
import { packageKey, packageRetries, sourceKey, sourceRetries, validDelays } from "./image-retries";
import { importOperations } from "./imports";
import { finishRun, type JobStore, queueState, startRun, taskEvent } from "./jobs";
import { askJoins, joinCounts, listed as listedJoin } from "./joins";
import { libraryViewOperations } from "./library-views";
import {
  initialSearchEngine,
  metaHealth,
  providerDetails,
  saveSearchEngine,
  searchEngineTest,
  startMetaSync,
} from "./meta";
import { applied, filterOwned, metaNetwork, networkTest, pluginNetwork, profileView, sourceNetwork } from "./network";
import { mockProviderUrl, oidcOperations } from "./oidc";
import { type MockOperation, mockUrl, op, problem } from "./op";
import { type MockPackage, packageIconSvg, packageView, queuePackageTask, syncPackageSources } from "./packages";
import { pageCount, pageSvg } from "./reader";
import { FILTERS, listSeries, searchSeries, seriesIndex, sourceChapters, sourceSeries } from "./sources";
import { updateRunOperations } from "./update-runs";
import { entryCandidates, matchSeries, resolveUrl, stableUuid, startMatching } from "./works";

type S = components["schemas"];

/** What a new user may do unless the admin says otherwise. */
const DEFAULT_GRANTS: S["Grants"] = {
  may_add: true,
  may_download: false,
  may_manage_matches: false,
  content_rating_ceiling: "suggestive",
  all_sources: true,
  allowed_sources: [],
};
const now = () => new Date().toISOString();

// --- guards, like the server's -------------------------------------------------------------

function setupRequired() {
  return problem(409, "setup_required", "Setup required", "Create the admin account first.");
}

/** The signed-in user, or the error response the server would send. */
function requireUser(): S["User"] | Response {
  if (db().users.length === 0) return setupRequired();
  const user = currentUser();
  if (!user) return problem(401, "unauthenticated", "Unauthenticated", "Sign in to continue.");
  return user;
}

function requireAdmin(): S["User"] | Response {
  const user = requireUser();
  if (user instanceof Response) return user;
  if (user.role !== "admin") return problem(403, "forbidden", "Forbidden", "Only admins may do this.");
  return user;
}

/** A user's library as `GET /library` lists it, by title. */
function libraryOf(user: S["User"]): S["LibraryEntry"][] {
  const d = db();
  return d.library
    .filter((e) => e.user_id === user.id)
    .flatMap((e) => {
      const work = d.works.find((w) => w.id === e.work_id);
      // As the server: never a work above the user's ceiling, whatever is in the library.
      if (!work || !withinCeiling(work.content_rating, user.grants.content_rating_ceiling)) return [];
      return [
        {
          work,
          added_at: e.added_at,
          new_chapters: e.new_chapters,
          auto_download: e.auto_download,
          bookmarks: bookmarksOf(user.id, work.id).length,
          ...readingStats(user.id, work.id),
        },
      ];
    })
    .sort((a, b) => a.work.title.localeCompare(b.work.title));
}

/** A user as the users endpoints and `/me` show them: whether they have a password, and a linked login. */
export function withAuthFlags(user: S["User"]): S["User"] {
  const d = db();
  return {
    ...user,
    has_password: d.passwords[user.username.toLowerCase()] !== undefined,
    sso: d.identities.some((i) => i.user_id === user.id),
  };
}

export function signIn(user: S["User"], method: "password" | "oidc" = "password"): S["LoginResponse"] {
  const d = db();
  d.currentUserId = user.id;
  d.sessionMethod = method;
  user.last_login_at = now();
  d.sessions = d.sessions.map((s) => ({ ...s, current: false }));
  d.sessions.unshift({
    id: newId(),
    current: true,
    user_agent: typeof navigator === "undefined" ? "test" : navigator.userAgent,
    ip: "192.0.2.10",
    created_at: now(),
    last_seen_at: now(),
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  if (typeof document !== "undefined") {
    // biome-ignore lint/suspicious/noDocumentCookie: the mock plays the server, which sets this cookie
    document.cookie = `panelarr_csrf=${csrfToken(user.id)}; path=/; SameSite=Lax`;
  }
  commit();
  return { user: withAuthFlags(user), csrf_token: csrfToken(user.id) };
}

function setupStatus(): S["SetupStatus"] {
  const d = db();
  return {
    admin_created: d.users.length > 0,
    setup_code_required: d.users.length === 0 && d.setupCode !== undefined,
    meta_configured: d.meta.check.configured,
    meta_ready: d.meta.check.ready,
    completed: d.setupCompletedAt !== undefined,
    ...(d.setupCompletedAt ? { completed_at: d.setupCompletedAt } : {}),
  };
}

function me(user: S["User"]): S["Me"] {
  const scopes: S["ApiKeyScope"][] = user.role === "admin" ? ["read", "write", "admin"] : ["read", "write"];
  return { user: withAuthFlags(user), auth: { method: "session", scopes } };
}

/** Like the server: letter case, spaces and dashes don't matter, and wrong codes are limited. */
function checkSetupCode(typed = "") {
  const d = db();
  if (d.setupCode === undefined) return undefined;
  const plain = (code: string) => code.replace(/[\s\p{Pd}]/gu, "").toUpperCase();
  if (plain(typed) && (d.wrongSetupCodes ?? 0) >= 10) {
    return HttpResponse.json(
      { type: "about:blank", title: "Too many requests", status: 429, code: "rate_limited" },
      { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "60" } },
    );
  }
  if (plain(typed) === plain(d.setupCode)) return undefined;
  if (plain(typed)) {
    d.wrongSetupCodes = (d.wrongSetupCodes ?? 0) + 1;
    commit();
  }
  return problem(403, "setup_code_invalid", "Setup code refused", "The setup code is missing or wrong.");
}

/** One more check of the metadata service: a provider being synced gains entries. */
function recheckMeta(): S["MetaConnection"] {
  const d = db();
  const check = d.meta.check;
  if (!check.configured) return d.meta;
  const providers = check.providers.map((p) =>
    d.syncing.includes(p.id) ? { ...p, records: p.records + 12_000, health: "ok" } : p,
  );
  const ready = check.reachable && check.admin_scope && providers.some((p) => p.records > 0);
  if (ready) d.syncing = [];
  d.meta = {
    ...d.meta,
    check: {
      ...check,
      providers,
      ready,
      checked_at: now(),
      ...(ready
        ? { problem: undefined }
        : { problem: "No metadata provider has entries yet. Start a sync of a provider and check again." }),
    },
  };
  commit();
  return d.meta;
}

const json = <T>(body: T, status = 200) => HttpResponse.json(body as object, { status });

/** A page of `items` from `page_token` (an offset here) and `page_size`. */
function paginate<T>(items: T[], url: URL): { items: T[]; next: string } {
  const size = Number(url.searchParams.get("page_size") ?? 30);
  const offset = Number(url.searchParams.get("page_token") || 0);
  const next = offset + size < items.length ? String(offset + size) : "";
  return { items: items.slice(offset, offset + size), next };
}

/** Catalogue entries the user may see, filtered and sorted as asked. */
function visibleCatalog(user: S["User"], url: URL): Array<[S["CatalogEntry"], number]> {
  const p = url.searchParams;
  const types = p.getAll("type");
  const statuses = p.getAll("status");
  const genres = p.getAll("genre");
  const from = Number(p.get("year_from") ?? 0);
  const to = Number(p.get("year_to") ?? 9999);
  const list = CATALOG.map((entry, i) => [entry, i] as [S["CatalogEntry"], number]).filter(
    ([e]) =>
      withinCeiling(e.content_rating, user.grants.content_rating_ceiling) &&
      withinLimit(e.content_rating, db().catalogSettings) &&
      (types.length === 0 || types.includes(e.type ?? "")) &&
      (statuses.length === 0 || statuses.includes(e.status ?? "")) &&
      genres.every((g) => e.genres.includes(g)) &&
      (e.year ?? 0) >= from &&
      (e.year ?? 0) <= to,
  );
  const sort = p.get("sort");
  const by: Record<string, (a: S["CatalogEntry"], b: S["CatalogEntry"]) => number> = {
    title: (a, b) => a.title.localeCompare(b.title),
    year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
  };
  const compare = sort ? by[sort] : undefined;
  if (compare) list.sort(([a], [b]) => compare(a, b));
  if (p.get("reverse") === "true") list.reverse();
  return list;
}

/** What the server's write-read-delete probe would say about a storage; undefined when fine. */
function storageCheck(kind: string, settings: S["StorageSettings"]): string | undefined {
  if (kind === "local") {
    if (!settings.root?.startsWith("/")) return "The directory must be an absolute path.";
    if (settings.root.startsWith("/readonly")) return `Can't write to ${settings.root}: read-only file system.`;
    return undefined;
  }
  if (!settings.endpoint || !/^https?:\/\//.test(settings.endpoint)) return "The endpoint must be an http(s) URL.";
  if (!settings.bucket) return "Name the bucket.";
  return undefined;
}

/** Marks a catalogue entry with the user's work for it, when it's in their library. */
function inLibrary<T extends { id: string }>(user: S["User"], entry: T): T & { library_work_id?: string } {
  const d = db();
  const work = d.works.find((w) => w.entry_id === entry.id);
  const mine = work && d.library.some((e) => e.user_id === user.id && e.work_id === work.id);
  return mine && work ? { ...entry, library_work_id: work.id } : entry;
}

/** May the user fix matches? */
function requireMatcher(): S["User"] | Response {
  const user = requireUser();
  if (user instanceof Response) return user;
  if (user.role !== "admin" && !user.grants.may_manage_matches) {
    return problem(403, "grant_required", "Not allowed", "You may not change matches.");
  }
  return user;
}

function canUseSource(user: S["User"], source: S["SourceInfo"]): boolean {
  if (!source.enabled || !source.present) return false;
  return user.role === "admin" || user.grants.all_sources || user.grants.allowed_sources.includes(source.id);
}

function usableSource(user: S["User"], id: string): S["SourceInfo"] | Response {
  const source = db().sources.find((s) => s.id === id);
  return source && canUseSource(user, source) ? source : problem(404, "not_found", "Not found", "No such source.");
}

/**
 * A source an admin may browse to test it: turned off is fine, but one its plugin no longer
 * lists, or of a plugin turned off, is gone.
 */
function browsableSource(id: string): S["SourceInfo"] | Response {
  const source = db().sources.find((s) => s.id === id);
  const plugin = db().plugins.find((p) => p.id === source?.plugin_id);
  return source?.present && plugin?.enabled !== false
    ? source
    : problem(404, "not_found", "Not found", "No such source, or its plugin no longer lists it.");
}

/** With `coverFaults`, a series' cover is the source's own image, which takes turns. */
function sourceCovered(sourceId: string, series: S["SourceSeries"]): S["SourceSeries"] {
  if (!db().coverFaults) return series;
  const query = new URLSearchParams({ ref: series.key, sig: "mock" });
  return { ...series, cover_url: `/api/v1/sources/${encodeURIComponent(sourceId)}/image?${query}` };
}

function seriesPage(list: S["SourceSeries"][], page: string | null): S["SourceSeriesPage"] {
  const n = Math.max(1, Number(page) || 1);
  const size = 12;
  return { series: list.slice((n - 1) * size, n * size), has_next_page: n * size < list.length };
}

function workView(user: S["User"], workId: string): S["Work"] | undefined {
  const d = db();
  // A joined work's ID answers with the one that stayed.
  const id = d.joinedInto[workId] ?? workId;
  const work = d.works.find((w) => w.id === id);
  if (!work) return undefined;
  const entry = d.library.find((e) => e.user_id === user.id && e.work_id === id);
  const match = entryMatchView(d, user, id);
  return {
    ...work,
    ...(work.unmatched
      ? { details: d.details[work.id] ?? { alt_titles: [], authors: [], artists: [], genres: [] } }
      : {}),
    ...(match ? { entry_match: match } : {}),
    in_library: entry !== undefined,
    ...(entry ? { added_at: entry.added_at } : {}),
    sources: (d.matching[id] ?? []).filter((row) => canUseSource(user, row.source)),
  };
}

/** A chapter the user may see, with its work and its place in the work's reading order. */
function findChapter(user: S["User"], asked: string) {
  const chapterId = db().chapterAliases[asked] ?? asked;
  for (const work of db().works) {
    if (!workView(user, work.id)) continue;
    const list = unifiedChapters(db(), work.id, user.id);
    const index = list.findIndex((c) => c.chapter.id === chapterId);
    if (index >= 0) return { work, list, index };
  }
  return undefined;
}

function findSeries(workId: string, seriesId: string): S["MatchSeries"] | undefined {
  for (const row of db().matching[workId] ?? []) {
    if (row.attached?.id === seriesId) return row.attached;
    const found = row.candidates.find((c) => c.id === seriesId);
    if (found) return found;
  }
  return undefined;
}

function refreshAttachedCount(workId: string): void {
  const work = db().works.find((w) => w.id === workId);
  if (work) work.attached_sources = (db().matching[workId] ?? []).filter((r) => r.attached).length;
}

/** Attaches a series to a work on its source; the series attached before becomes a candidate. */
function attachSeries(
  workId: string,
  ref: S["SeriesRef"],
  origin: S["MatchSeries"]["origin"],
  bestEffort = false,
): S["MatchSeries"] | undefined {
  const d = db();
  const work = d.works.find((w) => w.id === workId);
  const row = d.matching[workId]?.find((r) => r.source.id === ref.source_id);
  if (!work || !row) return undefined;
  const series = work.unmatched
    ? ownSeries(ref, origin)
    : matchSeries(
        ref.source_id,
        seriesIndex(ref.key),
        CATALOG.findIndex((e) => e.id === work.entry_id),
        "attached",
        origin,
        bestEffort,
      );
  if (!series) return undefined;
  const previous = row.attached;
  row.candidates = row.candidates.filter((c) => c.key !== ref.key);
  if (previous && previous.key !== ref.key) row.candidates.unshift({ ...previous, state: "candidate" });
  row.attached = series;
  row.status = "matched";
  refreshAttachedCount(workId);
  emit("work.updated", { work_id: workId });
  return series;
}

/** A series of a work without an entry: known by its own title. */
function ownSeries(ref: S["SeriesRef"], origin: S["MatchSeries"]["origin"]): S["MatchSeries"] | undefined {
  const series = sourceSeries(ref.source_id, seriesIndex(ref.key));
  if (!series) return undefined;
  return {
    id: stableUuid(`${ref.source_id}|${ref.key}|unmatched`),
    source_id: ref.source_id,
    key: series.key,
    title: series.title,
    state: "attached",
    origin,
    score: 1,
    priority: 0,
    evidence: {
      entry_title: series.title,
      matched_title: series.title,
      query: series.title,
      title_score: 1,
      authors_match: false,
      source_authors: series.authors,
      chapter_count: sourceChapters(ref.source_id, seriesIndex(ref.key)).length,
      best_effort: false,
    },
  };
}

/** The work that has a source's series attached. */
function workOfSeries(sourceId: string, key: string): S["WorkSummary"] | undefined {
  const d = db();
  return d.works.find((work) =>
    d.matching[work.id]?.some((row) => row.source.id === sourceId && row.attached?.key === key),
  );
}

/** A search result with its mark, when it is a work the user may see. */
function marked(user: S["User"], sourceId: string, series: S["SourceSeries"]): S["SourceSeries"] {
  const work = workOfSeries(sourceId, series.key);
  if (!work || !withinCeiling(work.content_rating, user.grants.content_rating_ceiling)) return series;
  const inLibrary = db().library.some((e) => e.user_id === user.id && e.work_id === work.id);
  return { ...series, work: { work_id: work.id, in_library: inLibrary } };
}

/** A call about matching a work: for who may fix matches, on a work they may see. */
function matching(workId: unknown, answer: (user: S["User"], work: S["WorkSummary"]) => Response): Response {
  const user = requireMatcher();
  if (user instanceof Response) return user;
  const view = workView(user, String(workId));
  const work = db().works.find((w) => w.id === view?.id);
  return work ? answer(user, work) : problem(404, "not_found", "Not found", "No such work.");
}

const refused = ({ status, code, detail }: Refusal) => problem(status, code, "Refused", detail);

/** May the user add series? */
function requireAdder(): S["User"] | Response {
  const user = requireUser();
  if (user instanceof Response) return user;
  if (user.role !== "admin" && !user.grants.may_add) {
    return problem(403, "grant_required", "Not allowed", "You may not add works.");
  }
  return user;
}

function searchableSources(user: S["User"]): S["SourceInfo"][] {
  return db().sources.filter(
    (source) =>
      canUseSource(user, source) &&
      source.capabilities.includes("search") &&
      db().plugins.find((p) => p.id === source.plugin_id)?.enabled !== false,
  );
}

function searchableSource(user: S["User"], id: string): S["SourceInfo"] | Response {
  return searchableSources(user).find((s) => s.id === id) ?? problem(404, "not_found", "Not found", "No such source.");
}

/** Puts an existing work in the user's library, or finds it there. */
function addWork(user: S["User"], work: S["WorkSummary"]): { entry: S["LibraryEntry"]; created: boolean } {
  const d = db();
  const existing = d.library.find((e) => e.user_id === user.id && e.work_id === work.id);
  if (existing) {
    const { added_at, new_chapters, auto_download } = existing;
    return {
      entry: {
        work,
        added_at,
        new_chapters,
        auto_download,
        bookmarks: bookmarksOf(user.id, work.id).length,
        ...readingStats(user.id, work.id),
      },
      created: false,
    };
  }
  const added = { user_id: user.id, work_id: work.id, added_at: now(), new_chapters: 0, auto_download: false };
  d.library.push(added);
  emit("library.changed", { work_id: work.id });
  return {
    entry: {
      work,
      added_at: added.added_at,
      new_chapters: 0,
      auto_download: false,
      bookmarks: 0,
      // As the server: zeros here; the list has the real numbers.
      chapters: 0,
      unread: 0,
      downloaded: 0,
      started: false,
    },
    created: true,
  };
}

/** A series added as it is, without a catalogue entry: the work that has it, else a new one. */
function addWithoutEntry(user: S["User"], ref: S["SeriesRef"]): { entry: S["LibraryEntry"] } | undefined {
  const have = workOfSeries(ref.source_id, ref.key);
  if (have) return addWork(user, have);
  const series = sourceSeries(ref.source_id, seriesIndex(ref.key));
  if (!series) return undefined;
  const d = db();
  const work: S["WorkSummary"] = {
    id: newId(),
    entry_id: "",
    unmatched: true,
    title: series.title,
    content_rating: "unknown",
    // As the server maps a source's status onto a work's.
    ...(series.status ? { status: series.status === "ongoing" ? "releasing" : series.status } : {}),
    ...(series.cover_url ? { cover_url: series.cover_url } : {}),
    attached_sources: 0,
  };
  d.works.push(work);
  d.details[work.id] = {
    ...(series.description ? { description: series.description } : {}),
    alt_titles: series.alt_titles,
    authors: series.authors,
    artists: series.artists,
    genres: series.genres,
  };
  startMatching(d, work);
  attachSeries(work.id, ref, "manual");
  return addWork(user, work);
}

/** Adds the entry's work (made once, shared) to the user's library, optionally attaching a series. */
export function addToLibrary(
  user: S["User"],
  entryId: string,
  source?: S["SeriesRef"],
): { entry: S["LibraryEntry"]; created: boolean } | undefined {
  const i = CATALOG.findIndex((e) => e.id === entryId);
  const entry = CATALOG[i];
  if (!entry) return undefined;
  const d = db();
  let work = d.works.find((w) => w.entry_id === entry.id);
  if (!work) {
    const s = summary(entry, i);
    work = {
      id: newId(),
      entry_id: entry.id,
      title: entry.title,
      ...(s.type ? { type: s.type } : {}),
      ...(s.status ? { status: s.status } : {}),
      content_rating: entry.content_rating,
      ...(s.year ? { year: s.year } : {}),
      cover_url: `/api/v1/catalog/entries/${entry.id}/cover`,
      attached_sources: 0,
    };
    d.works.push(work);
    startMatching(d, work);
  }
  if (source) attachSeries(work.id, source, "manual");
  return addWork(user, work);
}

/** A user's bookmarked chapters in a work, oldest bookmark first. */
function bookmarksOf(userId: string, workId: string): string[] {
  return db().bookmarks[userId]?.[workId] ?? [];
}

/** A user's reading in a work, as the library lists it. */
function readingStats(userId: string, workId: string) {
  const d = db();
  const chapters = unifiedChapters(d, workId, userId)
    .map((c) => c.chapter)
    .filter((c) => c.available);
  const mine = d.progress[userId] ?? {};
  const progress = chapters.map((c) => mine[c.id]).filter((p) => p !== undefined);
  const next = continueChapter(chapters, mine);
  const latest = chapters
    .map((c) => c.chosen?.uploaded_at ?? c.created_at)
    .sort()
    .at(-1);
  const lastRead = progress
    .map((p) => p.updated_at)
    .sort()
    .at(-1);
  const unread = chapters.filter((c) => !mine[c.id]?.completed).length;
  // When a later check last found one of its chapters (the newest that appeared).
  const updated = chapters
    .map((c) => d.appeared?.[c.id])
    .filter((at) => at !== undefined)
    .sort()
    .at(-1);
  return {
    chapters: chapters.length,
    unread,
    downloaded: chapters.filter((c) => c.downloaded).length,
    started: progress.length > 0,
    ...(next && unread > 0 ? { continue_chapter_id: next } : {}),
    ...(lastRead ? { last_read_at: lastRead } : {}),
    ...(latest ? { latest_chapter_at: latest } : {}),
    ...(updated ? { last_updated_at: updated } : {}),
  };
}

// --- the operations -----------------------------------------------------------------------

export const operations: MockOperation[] = [
  op("get", "/system/info", () => json({ ...systemInfo, setup_required: db().users.length === 0 })),

  op("get", "/system/health", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const ready = db().meta.check.ready;
    return json<S["SystemHealth"]>({
      ...health,
      status: ready ? "ok" : "degraded",
      components: health.components.map((c) =>
        c.name === "meta" && !ready ? { ...c, status: "failing", error: "No provider has entries yet" } : c,
      ),
    });
  }),

  // Setup

  op("get", "/setup", () => json(setupStatus())),

  op("post", "/setup/admin", async ({ request }) => {
    if (db().users.length > 0) return problem(409, "already_set_up", "Already set up", "The admin account exists.");
    const body = (await request.json()) as S["CreateSetupAdminRequest"];
    const refused = checkSetupCode(body.setup_code);
    if (refused) return refused;
    const user: S["User"] = {
      id: newId(),
      username: body.username,
      display_name: body.display_name ?? "",
      role: "admin",
      disabled: false,
      grants: {
        may_add: true,
        may_download: true,
        may_manage_matches: true,
        content_rating_ceiling: "pornographic",
        all_sources: true,
        allowed_sources: [],
      },
      created_at: now(),
    };
    db().users.push(user);
    db().passwords[body.username.toLowerCase()] = body.password;
    return json(signIn(user), 201);
  }),

  op("post", "/setup/complete", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    db().setupCompletedAt ??= now();
    commit();
    return json(setupStatus());
  }),

  // Auth

  op("post", "/auth/login", async ({ request }) => {
    const d = db();
    if (d.users.length === 0) return setupRequired();
    if (d.failedLogins >= 5) {
      return HttpResponse.json(
        {
          type: "about:blank",
          title: "Too many requests",
          status: 429,
          code: "rate_limited",
          detail: "Too many failed sign-ins. Wait a moment and try again.",
        },
        { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "30" } },
      );
    }
    const body = (await request.json()) as S["LoginRequest"];
    const user = d.users.find((u) => u.username.toLowerCase() === body.username.toLowerCase());
    // With passwords for admins only, anyone else is refused just like a wrong password.
    const allowed = d.oidc?.password !== "admins" || user?.role === "admin";
    const password = user ? d.passwords[user.username.toLowerCase()] : undefined;
    if (!user || password === undefined || password !== body.password || user.disabled || !allowed) {
      d.failedLogins += 1;
      commit();
      return problem(401, "invalid_credentials", "Invalid credentials", "Wrong username or password.");
    }
    d.failedLogins = 0;
    return json(signIn(user));
  }),

  op("post", "/auth/logout", () => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    d.sessions = d.sessions.filter((s) => !s.current);
    d.currentUserId = undefined;
    const atProvider = d.oidc?.logout === "provider" && d.sessionMethod === "oidc";
    d.sessionMethod = undefined;
    syncSessionCookie();
    commit();
    endStreams();
    if (atProvider) {
      const loginPage = new URL("login", document.baseURI).href;
      return json<S["LogoutResult"]>({
        redirect_to: mockProviderUrl("end-session", { post_logout_redirect_uri: loginPage }),
      });
    }
    return new HttpResponse(null, { status: 204 });
  }),

  op("post", "/auth/invites/check", async ({ request }) => {
    const { token } = (await request.json()) as S["InviteToken"];
    const invite = db().invites.find((i) => i.token === token && Date.parse(i.expires_at) > Date.now());
    if (!invite)
      return problem(404, "invite_invalid", "Invite not valid", "This invite link is unknown, used or expired.");
    return json<S["InviteCheck"]>({ role: invite.role, expires_at: invite.expires_at });
  }),

  op("post", "/auth/invites/accept", async ({ request }) => {
    const body = (await request.json()) as S["AcceptInviteRequest"];
    const d = db();
    const invite = d.invites.find((i) => i.token === body.token && Date.parse(i.expires_at) > Date.now());
    if (!invite)
      return problem(404, "invite_invalid", "Invite not valid", "This invite link is unknown, used or expired.");
    if (invite.role !== "admin" && d.oidc?.password === "admins") {
      return problem(
        403,
        "password_admins_only",
        "Forbidden",
        "password sign-in is for admins only: accept this invite with single sign-on",
      );
    }
    if (d.users.some((u) => u.username.toLowerCase() === body.username.toLowerCase())) {
      return HttpResponse.json(
        {
          type: "about:blank",
          title: "Invalid request",
          status: 400,
          code: "invalid_request",
          detail: "That username is taken.",
          errors: [{ field: "username", message: "is taken" }],
        },
        { status: 400, headers: { "Content-Type": "application/problem+json" } },
      );
    }
    const user: S["User"] = {
      id: newId(),
      username: body.username,
      display_name: body.display_name ?? "",
      role: invite.role,
      disabled: false,
      grants: invite.grants,
      created_at: now(),
    };
    d.users.push(user);
    d.passwords[body.username.toLowerCase()] = body.password;
    d.invites = d.invites.filter((i) => i !== invite);
    return json(signIn(user), 201);
  }),

  // Me

  op("get", "/me", () => {
    const user = requireUser();
    return user instanceof Response ? user : json(me(user));
  }),

  op("patch", "/me", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["UpdateMeRequest"];
    if (body.display_name !== undefined) user.display_name = body.display_name;
    commit();
    return json(me(user));
  }),

  op("post", "/me/password", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["ChangePasswordRequest"];
    const d = db();
    // A user created by single sign-on sets a first password with an empty current one.
    const current = d.passwords[user.username.toLowerCase()] ?? "";
    if (current !== body.current_password) {
      return problem(403, "invalid_credentials", "Invalid credentials", "The current password is wrong.");
    }
    d.passwords[user.username.toLowerCase()] = body.new_password;
    d.sessions = d.sessions.filter((s) => s.current);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/me/sessions", () => {
    const user = requireUser();
    return user instanceof Response ? user : json<S["SessionList"]>({ sessions: db().sessions });
  }),

  op("delete", "/me/sessions/{id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.sessions.some((s) => s.id === params.id)) return problem(404, "not_found", "Not found");
    d.sessions = d.sessions.filter((s) => s.id !== params.id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/me/api-keys", () => {
    const user = requireUser();
    return user instanceof Response ? user : json<S["ApiKeyList"]>({ api_keys: db().apiKeys });
  }),

  op("post", "/me/api-keys", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["CreateApiKeyRequest"];
    if (user.role !== "admin" && body.scopes.some((s) => s === "admin" || s === "metrics:read")) {
      return problem(403, "forbidden", "Forbidden", "Only admins may create keys with the admin or metrics scope.");
    }
    const secret = `pnl_${crypto.randomUUID().replaceAll("-", "")}`;
    const created: S["ApiKey"] = {
      id: newId(),
      name: body.name,
      prefix: secret.slice(0, 8),
      scopes: body.scopes,
      created_at: now(),
      ...(body.expires_at ? { expires_at: body.expires_at } : {}),
    };
    db().apiKeys.unshift(created);
    commit();
    return json<S["ApiKeyCreated"]>({ api_key: created, key: secret }, 201);
  }),

  op("delete", "/me/api-keys/{id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    d.apiKeys = d.apiKeys.filter((k) => k.id !== params.id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // The metadata service connection

  op("get", "/system/meta", () => {
    const user = requireAdmin();
    return user instanceof Response ? user : json(db().meta);
  }),

  op("put", "/system/meta", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (d.meta.managed_by_env) return problem(409, "managed_by_env", "Managed by the environment");
    const body = (await request.json()) as S["SetMetaConnectionRequest"];
    if (!/^https?:\/\/\S+$/.test(body.url)) {
      return problem(
        422,
        "meta_check_failed",
        "The metadata service check failed",
        `Can't reach ${body.url}: not an http(s) URL.`,
      );
    }
    if (!body.api_key && !d.meta.check.configured) {
      return problem(
        422,
        "meta_check_failed",
        "The metadata service check failed",
        "The service needs an admin API key.",
      );
    }
    if (body.api_key === "wrong") {
      return problem(422, "meta_check_failed", "The metadata service check failed", "The API key was rejected.");
    }
    d.meta = {
      url: body.url,
      managed_by_env: false,
      check: {
        configured: true,
        reachable: true,
        key_valid: true,
        admin_scope: true,
        ready: false,
        problem: "No metadata provider has entries yet. Start a sync of a provider and check again.",
        providers: [{ id: "example-provider", health: "ok", records: 0 }],
        checked_at: now(),
      },
    };
    return json(recheckMeta());
  }),

  op("post", "/system/meta/check", () => {
    const user = requireAdmin();
    return user instanceof Response ? user : json(recheckMeta());
  }),

  op("post", "/system/meta/providers/{provider}/sync", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const provider = String(params.provider);
    if (!db().meta.check.providers.some((p) => p.id === provider)) return problem(404, "not_found", "Not found");
    const d = db();
    d.syncing.push(provider);
    const text = await request.text();
    const kind = (text ? (JSON.parse(text) as S["RunMetaSyncRequest"]).kind : undefined) ?? "dump";
    const run = startMetaSync(d, provider, kind, `sr-${200 + d.metaSyncRuns.length + 1}`);
    commit();
    return json<S["MetaSyncStarted"]>({ run_id: run.id }, 202);
  }),

  op("get", "/system/meta/providers", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["MetaProviderList"]>({ providers: providerDetails(db()) });
  }),

  op("get", "/system/meta/sync-runs", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const provider = url.searchParams.get("provider");
    const { items, next } = paginate(
      db().metaSyncRuns.filter((r) => !provider || r.provider === provider),
      url,
    );
    return json<S["MetaSyncRunList"]>({ runs: items, next_page_token: next });
  }),

  op("get", "/system/meta/sync-runs/{sync_run_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const run = db().metaSyncRuns.find((r) => r.id === params.sync_run_id);
    return run ? json(run) : problem(404, "not_found", "Not found", "No such sync run.");
  }),

  // meta's duplicates and their judge

  op("get", "/system/joins", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const state = url.searchParams.get("state") ?? "open";
    const d = db();
    const held = (j: S["WorkJoin"]) => j.reasons.length > 0;
    const wanted: Record<string, (j: S["WorkJoin"]) => boolean> = {
      open: (j) => j.state === "found" || j.state === "asked",
      safe: (j) => j.state === "found" && !held(j),
      held: (j) => j.state === "found" && held(j),
      queued: (j) => j.state === "asked",
      apart: (j) => j.state === "apart",
      joined: (j) => j.state === "joined",
    };
    const when = (j: S["WorkJoin"]) => j.joined_at ?? j.found_at;
    const all = d.joins.filter(wanted[state] ?? (() => false)).sort((a, b) => when(b).localeCompare(when(a)));
    const { items, next } = paginate(all, url);
    return json<S["WorkJoinList"]>({
      joins: items.map((j) => listedJoin(d, j)),
      counts: joinCounts(d.joins),
      as_of: now(),
      next_page_token: next,
    });
  }),

  op("get", "/system/catalog/settings", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["CatalogSettings"]>(db().catalogSettings);
  }),

  op("put", "/system/catalog/settings", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    db().catalogSettings = (await request.json()) as S["CatalogSettings"];
    commit();
    return json<S["CatalogSettings"]>(db().catalogSettings);
  }),

  op("get", "/system/joins/settings", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["WorkJoinSettings"]>({ automatic: db().joinAutomatic });
  }),

  op("put", "/system/joins/settings", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const { automatic } = (await request.json()) as S["WorkJoinSettings"];
    const d = db();
    d.joinAutomatic = automatic;
    const safe = d.joins.filter((j) => j.state === "found" && j.reasons.length === 0 && !j.problem);
    if (automatic && safe.length > 0) askJoins(d, safe, { automatic: true });
    commit();
    return json<S["WorkJoinSettings"]>({ automatic });
  }),

  op("post", "/system/joins/join-safe", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const text = await request.text();
    const { found_before } = (text ? JSON.parse(text) : {}) as S["JoinSafeRequest"];
    const d = db();
    const taken = d.joins.filter(
      (j) =>
        ((j.state === "found" && j.reasons.length === 0) || (j.state === "asked" && j.automatic)) &&
        (!found_before || Date.parse(j.found_at) <= Date.parse(found_before)),
    );
    const task = taken.length > 0 ? askJoins(d, taken) : undefined;
    commit();
    return json<S["JoinQueued"]>({ queued: taken.length, ...(task ? { task_id: task.id } : {}) }, 202);
  }),

  op("post", "/system/joins/{join_id}/join", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["JoinRequest"];
    const d = db();
    const found = d.joins.find((j) => j.id === params.join_id);
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.state === "joined") return problem(409, "already_joined", "Already joined", "They are one already.");
    if (found.state === "apart") return problem(409, "kept_apart", "Kept apart", "An admin keeps the two apart.");
    if (found.revision !== body.revision)
      return problem(409, "pair_changed", "The pair changed", "Read the list again.");
    if (found.reasons.length > 0 && !body.force)
      return problem(409, "pair_held", "Left apart", "There are reasons against joining it.");
    const task = askJoins(d, [found], { force: body.force === true });
    commit();
    return json<S["JoinQueued"]>({ queued: 1, task_id: task.id }, 202);
  }),

  op("put", "/system/joins/{join_id}/apart", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().joins.find((j) => j.id === params.join_id);
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.state === "joined") return problem(409, "already_joined", "Already joined", "They are one already.");
    found.state = "apart";
    delete found.task_id;
    delete found.problem;
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("delete", "/system/joins/{join_id}/apart", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().joins.find((j) => j.id === params.join_id);
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.state === "apart") found.state = "found";
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/system/meta/duplicates", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const status = url.searchParams.get("status") ?? "open";
    const min = Number(url.searchParams.get("min_score") ?? 0);
    const judged = url.searchParams.get("judged_only") === "true";
    const pairs = db()
      .duplicates.filter((p) => p.status === status && p.score >= min && (!judged || p.verdict))
      .sort((a, b) => b.score - a.score);
    const { items, next } = paginate(pairs, url);
    return json<S["DuplicatePage"]>({ pairs: items, next_page_token: next, total_size: pairs.length });
  }),

  op("get", "/system/meta/duplicates/{pair_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().duplicates.find((p) => p.id === Number(params.pair_id));
    return found ? json(found) : problem(404, "not_found", "Not found", "No such pair.");
  }),

  op("post", "/system/meta/duplicates/{pair_id}/confirm", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().duplicates.find((p) => p.id === Number(params.pair_id));
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.status !== "open") return problem(409, "pair_decided", "Already decided", "This pair was decided.");
    const text = await request.text();
    const body = (text ? JSON.parse(text) : {}) as S["ConfirmDuplicateRequest"];
    // Without a choice, the more popular one (here: the better rated) stays.
    const keep = body.keep ?? ((found.entry_a.rating ?? 0) >= (found.entry_b.rating ?? 0) ? "a" : "b");
    Object.assign(found, {
      status: "confirmed",
      decided_at: now(),
      decided_by: user.username,
      updated_at: now(),
      ...(body.note ? { note: body.note } : {}),
    });
    commit();
    return json<S["ConfirmedDuplicate"]>({
      pair: found,
      entry_id: keep === "a" ? found.entry_a.id : found.entry_b.id,
    });
  }),

  op("post", "/system/meta/duplicates/{pair_id}/dismiss", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().duplicates.find((p) => p.id === Number(params.pair_id));
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.status !== "open") return problem(409, "pair_decided", "Already decided", "This pair was decided.");
    const text = await request.text();
    const body = (text ? JSON.parse(text) : {}) as S["DuplicateNote"];
    Object.assign(found, {
      status: "dismissed",
      decided_at: now(),
      decided_by: user.username,
      updated_at: now(),
      ...(body.note ? { note: body.note } : {}),
    });
    commit();
    return json(found);
  }),

  op("post", "/system/meta/duplicates/{pair_id}/reopen", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().duplicates.find((p) => p.id === Number(params.pair_id));
    if (!found) return problem(404, "not_found", "Not found", "No such pair.");
    if (found.status !== "dismissed")
      return problem(409, "pair_decided", "Not dismissed", "Only dismissals can be taken back.");
    found.status = "open";
    found.updated_at = now();
    delete found.decided_at;
    delete found.decided_by;
    delete found.note;
    commit();
    return json(found);
  }),

  op("get", "/system/meta/duplicate-judge", () => {
    const user = requireAdmin();
    return user instanceof Response ? user : json(db().judge);
  }),

  op("put", "/system/meta/duplicate-judge", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["DuplicateJudgeSettings"];
    if (!body.kind) return problem(400, "invalid_request", "Invalid settings", "kind: required");
    const d = db();
    // As the service does: without a new key, the stored one is kept only for the same
    // provider and URL, and dropped otherwise.
    const kept = body.kind === d.judge.kind && (body.url ?? "") === (d.judge.url ?? "");
    const hasKey = Boolean(body.api_key) || (kept && d.judge.has_api_key);
    d.judgeKey = body.api_key || (kept ? d.judgeKey : undefined);
    d.judge = {
      enabled: body.enabled,
      kind: body.kind,
      ...(body.url ? { url: body.url } : {}),
      ...(body.model ? { model: body.model } : {}),
      has_api_key: hasKey,
      covers: body.covers ?? false,
      origin: "admin",
    };
    commit();
    return json(d.judge);
  }),

  op("post", "/system/meta/duplicate-judge/test", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json(judgeTest((await request.json()) as S["DuplicateJudgeSettings"]));
  }),

  op("post", "/system/meta/duplicate-judge/reset", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    d.judge = initialDuplicates().judge;
    d.judgeKey = undefined;
    commit();
    return json(d.judge);
  }),

  // meta's search engine

  op("get", "/system/meta/search-engine", () => {
    const user = requireAdmin();
    return user instanceof Response ? user : json(db().searchEngine);
  }),

  op("put", "/system/meta/search-engine", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["SearchEngineSettings"];
    const tested = searchEngineTest(body);
    if (!tested.ok) return problem(422, "search_engine_check_failed", "The search engine check failed", tested.error);
    const d = db();
    if (body.api_key) d.searchEngineKey = body.api_key;
    saveSearchEngine(d.searchEngine, body);
    commit();
    return json(d.searchEngine);
  }),

  op("post", "/system/meta/search-engine/test", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json(searchEngineTest((await request.json()) as S["SearchEngineSettings"]));
  }),

  op("post", "/system/meta/search-engine/reset", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    d.searchEngine = initialSearchEngine();
    d.searchEngineKey = undefined;
    commit();
    return json(d.searchEngine);
  }),

  op("get", "/system/meta/health", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    // As the server does: it can only ask the metadata service once it's connected.
    if (!db().meta.check.configured) {
      return problem(503, "meta_unavailable", "The metadata service isn't connected", "Connect it first.");
    }
    return json(metaHealth(db()));
  }),

  op("post", "/system/meta/entries/{entry_id}/refresh", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    if (!CATALOG.some((e) => e.id === params.entry_id)) return problem(404, "not_found", "Not found");
    // The second entry's other provider is down, to show a partial refresh.
    return json<S["MetaEntryRefresh"]>(
      params.entry_id === "ent_1002"
        ? { refreshed: ["example-provider"], failed: { "other-provider": "The provider answered 503" } }
        : { refreshed: ["example-provider"], failed: {} },
    );
  }),

  // Plugins (the wizard's optional step; the full admin comes later)

  op("get", "/plugins", () => {
    const user = requireAdmin();
    return user instanceof Response ? user : json<S["PluginList"]>({ plugins: db().plugins });
  }),

  op("post", "/plugins", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["RegisterPluginRequest"];
    if (!/^https?:\/\/\S+$/.test(body.url)) {
      return problem(422, "plugin_unreachable", "The plugin didn't answer", `Can't reach ${body.url}.`);
    }
    const id = body.id ?? "example";
    if (db().plugins.some((p) => p.id === id))
      return problem(409, "plugin_id_taken", "ID taken", `A plugin "${id}" exists.`);
    const added: S["Plugin"] = {
      id,
      url: body.url,
      enabled: true,
      name: "Example Source Plugin",
      plugin_id: "example",
      version: "0.1.0",
      contracts: ["panelarr.source.v1"],
      capabilities: ["latest", "search"],
      has_config: false,
      health: "ok",
      checked_at: now(),
      source_count: 3,
      created_at: now(),
    };
    db().plugins.push(added);
    // The example plugin lists the example sources.
    if (id === "example" && !db().sources.some((source) => source.plugin_id === id)) {
      db().sources.push(...structuredClone(sourceFixtures));
    }
    commit();
    return json(added, 201);
  }),

  op("get", "/plugins/{plugin_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().plugins.find((p) => p.id === params.plugin_id);
    return found ? json(found) : problem(404, "not_found", "Not found");
  }),

  op("patch", "/plugins/{plugin_id}", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().plugins.find((p) => p.id === params.plugin_id);
    if (!found) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["UpdatePluginRequest"];
    if (body.url !== undefined) {
      if (!/^https?:\/\/\S+$/.test(body.url))
        return problem(422, "plugin_unreachable", "The plugin didn't answer", `Can't reach ${body.url}.`);
      found.url = body.url;
    }
    if (body.enabled !== undefined) found.enabled = body.enabled;
    commit();
    return json(found);
  }),

  op("delete", "/plugins/{plugin_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    d.plugins = d.plugins.filter((p) => p.id !== params.plugin_id);
    d.sources = d.sources.filter((source) => source.plugin_id !== params.plugin_id);
    // Its own network items go with it.
    const mine = (item: { owner?: S["NetworkProfile"]["owner"] }) =>
      item.owner !== undefined &&
      item.owner.kind !== "provider" &&
      (item.owner.kind === "plugin" ? item.owner.id : item.owner.id.split(":")[0]) === params.plugin_id;
    d.solvers = d.solvers.filter((x) => !mine(x));
    d.proxies = d.proxies.filter((x) => !mine(x));
    d.profiles = d.profiles.filter((x) => !mine(x));
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("post", "/plugins/{plugin_id}/sync", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = db().plugins.find((p) => p.id === params.plugin_id);
    if (!found) return problem(404, "not_found", "Not found");
    checkPlugin(found);
    return json(found);
  }),

  // Shared network services: solvers, proxies, profiles and where they're assigned.
  op("get", "/network/solvers", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["SolverList"]>({ solvers: filterOwned(db().solvers, new URL(request.url)) });
  }),

  op("post", "/network/solvers", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["NewSolver"];
    if (db().solvers.some((s) => s.id === body.id)) return problem(409, "id_taken", "ID taken", "Pick another ID.");
    const solver: S["Solver"] = { as_response_fallback: false, ...body, created_at: now(), updated_at: now() };
    db().solvers.push(solver);
    commit();
    return json(solver, 201);
  }),

  op("post", "/network/solvers/test", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["NewSolver"];
    return json(networkTest(body.url, "solver"));
  }),

  op("patch", "/network/solvers/{solver_id}", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const solver = db().solvers.find((s) => s.id === params.solver_id);
    if (!solver) return problem(404, "not_found", "Not found");
    Object.assign(solver, (await request.json()) as S["UpdateSolverRequest"], { updated_at: now() });
    commit();
    return json(solver);
  }),

  op("delete", "/network/solvers/{solver_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const users = db().profiles.filter((p) => p.solver_id === params.solver_id);
    if (users.length > 0) {
      return problem(409, "in_use", "In use", `Used by ${users.map((p) => p.name).join(", ")}.`);
    }
    db().solvers = db().solvers.filter((s) => s.id !== params.solver_id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("post", "/network/solvers/{solver_id}/test", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const solver = db().solvers.find((s) => s.id === params.solver_id);
    return solver ? json(networkTest(solver.url, "solver")) : problem(404, "not_found", "Not found");
  }),

  op("get", "/network/proxies", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["ProxyList"]>({ proxies: filterOwned(db().proxies, new URL(request.url)) });
  }),

  op("post", "/network/proxies", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const { password, ...body } = (await request.json()) as S["NewProxy"];
    if (db().proxies.some((p) => p.id === body.id)) return problem(409, "id_taken", "ID taken", "Pick another ID.");
    const proxy: S["Proxy"] = { ...body, has_password: !!password, created_at: now(), updated_at: now() };
    db().proxies.push(proxy);
    if (password) db().proxyPasswords[proxy.id] = password;
    commit();
    return json(proxy, 201);
  }),

  op("post", "/network/proxies/test", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const body = (await request.json()) as S["ProxyTestRequest"];
    return json(networkTest(body.url ? `${body.proxy.url} ${body.url}` : body.proxy.url, "proxy"));
  }),

  op("patch", "/network/proxies/{proxy_id}", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const proxy = d.proxies.find((p) => p.id === params.proxy_id);
    if (!proxy) return problem(404, "not_found", "Not found");
    const { password, username, ...rest } = (await request.json()) as S["UpdateProxyRequest"] & { password?: string };
    Object.assign(proxy, rest, { updated_at: now() });
    if (username === "") {
      // No user: no credentials at all.
      delete proxy.username;
      delete d.proxyPasswords[proxy.id];
    } else if (username !== undefined) proxy.username = username;
    if (password) d.proxyPasswords[proxy.id] = password;
    proxy.has_password = !!d.proxyPasswords[proxy.id];
    commit();
    return json(proxy);
  }),

  op("delete", "/network/proxies/{proxy_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const users = db().profiles.filter((p) => p.proxy_id === params.proxy_id);
    if (users.length > 0) {
      return problem(409, "in_use", "In use", `Used by ${users.map((p) => p.name).join(", ")}.`);
    }
    db().proxies = db().proxies.filter((p) => p.id !== params.proxy_id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("post", "/network/proxies/{proxy_id}/test", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const proxy = db().proxies.find((p) => p.id === params.proxy_id);
    if (!proxy) return problem(404, "not_found", "Not found");
    const body = (await request.json().catch(() => ({}))) as { url?: string };
    return json(networkTest(body.url ? `${proxy.url} ${body.url}` : proxy.url, "proxy"));
  }),

  op("get", "/network/profiles", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const profiles = filterOwned(d.profiles, new URL(request.url)).map((p) => profileView(d, p));
    return json<S["NetworkProfileList"]>({ profiles });
  }),

  op("post", "/network/profiles", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const body = (await request.json()) as S["NewNetworkProfile"];
    if (d.profiles.some((p) => p.id === body.id)) return problem(409, "id_taken", "ID taken", "Pick another ID.");
    const bad = checkProfile(body, body.owner);
    if (bad) return bad;
    const profile = {
      headers: {},
      timeouts: {},
      user_agent: { mode: "default" as const },
      ...body,
      created_at: now(),
      updated_at: now(),
    };
    d.profiles.push(profile);
    commit();
    return json(profileView(d, profile), 201);
  }),

  op("put", "/network/profiles/{profile_id}", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const profile = d.profiles.find((p) => p.id === params.profile_id);
    if (!profile) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["NetworkProfileSettings"];
    const bad = checkProfile(body, profile.owner);
    if (bad) return bad;
    // A PUT replaces every setting: anything left out goes back to the plugin's own.
    const next = {
      id: profile.id,
      ...(profile.owner ? { owner: profile.owner } : {}),
      headers: {},
      timeouts: {},
      user_agent: { mode: "default" as const },
      ...body,
      created_at: profile.created_at,
      updated_at: now(),
    };
    d.profiles = d.profiles.map((p) => (p.id === profile.id ? next : p));
    commit();
    return json(profileView(d, next));
  }),

  op("delete", "/network/profiles/{profile_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (d.assignments.some((a) => a.profile_id === params.profile_id)) {
      return problem(409, "in_use", "In use", "It's assigned somewhere: unassign it first.");
    }
    d.profiles = d.profiles.filter((p) => p.id !== params.profile_id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/plugins/{plugin_id}/network", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.plugins.some((p) => p.id === params.plugin_id)) return problem(404, "not_found", "Not found");
    return json(pluginNetwork(d, String(params.plugin_id), d.sources));
  }),

  op("get", "/sources/{source_id}/network", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const source = d.sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    const view = sourceNetwork(d, source);
    return json<S["SourceNetwork"]>({ ...view, applied: applied(d, view) });
  }),

  // Image retries: an extension's setting for all its sources, and a source's own.
  op("get", "/plugins/{plugin_id}/packages/{package_id}/image-retries", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.plugins.some((p) => p.id === params.plugin_id)) return problem(404, "not_found", "Not found");
    return json(packageRetries(d, String(params.plugin_id), String(params.package_id)));
  }),

  op("put", "/plugins/{plugin_id}/packages/{package_id}/image-retries", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.plugins.some((p) => p.id === params.plugin_id)) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["ImageRetriesInput"];
    if (!validDelays(body.delays_ms)) {
      return problem(400, "invalid_request", "Invalid delays", "At most 5 waits, each 0 to 30000 ms.");
    }
    d.imageRetries[packageKey(String(params.plugin_id), String(params.package_id))] = {
      delays_ms: body.delays_ms,
      updated_at: now(),
    };
    commit();
    return json(packageRetries(d, String(params.plugin_id), String(params.package_id)));
  }),

  op("delete", "/plugins/{plugin_id}/packages/{package_id}/image-retries", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.plugins.some((p) => p.id === params.plugin_id)) return problem(404, "not_found", "Not found");
    delete d.imageRetries[packageKey(String(params.plugin_id), String(params.package_id))];
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/sources/{source_id}/image-retries", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const source = d.sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    return json(sourceRetries(d, source));
  }),

  op("put", "/sources/{source_id}/image-retries", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const source = d.sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["ImageRetriesInput"];
    if (!validDelays(body.delays_ms)) {
      return problem(400, "invalid_request", "Invalid delays", "At most 5 waits, each 0 to 30000 ms.");
    }
    d.imageRetries[sourceKey(source.id)] = { delays_ms: body.delays_ms, updated_at: now() };
    commit();
    return json(sourceRetries(d, source));
  }),

  op("delete", "/sources/{source_id}/image-retries", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const source = d.sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    delete d.imageRetries[sourceKey(source.id)];
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/system/meta/network", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    if (!d.meta.check.configured) {
      return problem(503, "meta_unavailable", "Metadata service unavailable", "Connect the metadata service first.");
    }
    return json(
      metaNetwork(
        d,
        d.meta.check.providers.map((p) => p.id),
      ),
    );
  }),

  op("get", "/network/assignments", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    return json<S["NetworkAssignmentList"]>({ assignments: db().assignments });
  }),

  op("put", "/network/assignments", async ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const body = (await request.json()) as S["NetworkAssignmentRequest"];
    const targetId = body.target_id ?? "";
    if (body.profile_id && !d.profiles.some((p) => p.id === body.profile_id)) {
      return problem(400, "invalid_request", "Unknown profile", "No such profile.");
    }
    const assignment: S["NetworkAssignment"] = {
      target_kind: body.target_kind,
      target_id: targetId,
      ...(body.profile_id ? { profile_id: body.profile_id } : {}),
      plugin_default: body.plugin_default === true,
      updated_at: now(),
    };
    d.assignments = [
      ...d.assignments.filter((a) => !(a.target_kind === body.target_kind && a.target_id === targetId)),
      assignment,
    ];
    commit();
    return json(assignment);
  }),

  op("delete", "/network/assignments", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const url = new URL(request.url);
    const kind = url.searchParams.get("target_kind");
    const id = url.searchParams.get("target_id") ?? "";
    const before = d.assignments.length;
    d.assignments = d.assignments.filter((a) => !(a.target_kind === kind && a.target_id === id));
    if (d.assignments.length === before) return problem(404, "not_found", "Not found");
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Packages (e.g. extensions) of a plugin that hosts many sites.
  op("get", "/plugins/{plugin_id}/packages", ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const plugin = packagesPlugin(String(params.plugin_id));
    if (plugin instanceof Response) return plugin;
    const url = new URL(request.url);
    const q = url.searchParams.get("q")?.toLowerCase();
    const lang = url.searchParams.get("lang");
    const list = (db().packages[plugin.id] ?? []).filter(
      (p) =>
        (!q || [p.name, ...p.sources.map((s) => s.name)].some((name) => name.toLowerCase().includes(q))) &&
        (!lang || p.sources.some((s) => s.lang === lang)) &&
        (url.searchParams.get("installed") !== "true" || p.installed) &&
        (url.searchParams.get("updates") !== "true" || p.update_available) &&
        (!url.searchParams.get("origin_id") || p.offers.some((o) => o.origin_id === url.searchParams.get("origin_id"))),
    );
    return json<S["PackageList"]>({ packages: list.map((p) => packageView(db(), plugin.id, p)) });
  }),

  op("get", "/plugins/{plugin_id}/packages/{package_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    return json(packageView(db(), found.plugin.id, found.pkg));
  }),

  op("get", "/plugins/{plugin_id}/packages/{package_id}/icon", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    return new HttpResponse(packageIconSvg(found.pkg.name), {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=86400" },
    });
  }),

  op("get", "/plugins/{plugin_id}/origins", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const plugin = packagesPlugin(String(params.plugin_id));
    if (plugin instanceof Response) return plugin;
    return json<S["PackageOriginList"]>({ origins: db().origins[plugin.id] ?? [] });
  }),

  op("post", "/plugins/{plugin_id}/origins/{origin_id}/refresh", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const plugin = packagesPlugin(String(params.plugin_id));
    if (plugin instanceof Response) return plugin;
    const origin = db().origins[plugin.id]?.find((o) => o.id === params.origin_id);
    if (!origin) return problem(404, "not_found", "Not found", "No such store.");
    delete origin.error;
    origin.refreshed_at = now();
    commit();
    return json(origin);
  }),

  op("post", "/plugins/{plugin_id}/packages/{package_id}/reload", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    if (!found.pkg.installed) return problem(409, "not_installed", "Not installed", "Install it first.");
    delete found.pkg.error;
    commit();
    return json(packageView(db(), found.plugin.id, found.pkg));
  }),

  op("post", "/plugins/{plugin_id}/packages/{package_id}/install", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    const body = (await request.json().catch(() => ({}))) as S["InstallPackageRequest"];
    const task = queuePackageTask(db(), found.plugin.id, found.pkg, "install", user.id, body.origin_id);
    commit();
    return json<S["TaskRef"]>({ task_id: task.id }, 202);
  }),

  op("post", "/plugins/{plugin_id}/packages/{package_id}/update", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    const task = queuePackageTask(db(), found.plugin.id, found.pkg, "update", user.id);
    commit();
    return json<S["TaskRef"]>({ task_id: task.id }, 202);
  }),

  op("delete", "/plugins/{plugin_id}/packages/{package_id}", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    const task = queuePackageTask(db(), found.plugin.id, found.pkg, "uninstall", user.id);
    commit();
    return json<S["TaskRef"]>({ task_id: task.id }, 202);
  }),

  op("put", "/plugins/{plugin_id}/packages/{package_id}/languages", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const found = pluginPackage(String(params.plugin_id), String(params.package_id));
    if (found instanceof Response) return found;
    const pkg = found.pkg;
    const { enabled_langs } = (await request.json()) as S["PackageLanguages"];
    pkg.enabled_langs = enabled_langs.filter((lang) => pkg.langs.includes(lang));
    // The server syncs the plugin before answering.
    syncPackageSources(db(), found.plugin.id);
    commit();
    return json(packageView(db(), found.plugin.id, pkg));
  }),

  op("get", "/plugins/{plugin_id}/config", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const config = db().pluginConfigs[String(params.plugin_id)];
    if (!config) return problem(404, "no_config", "No settings", "This plugin has no settings.");
    return json(config);
  }),

  op("put", "/plugins/{plugin_id}/config", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const config = db().pluginConfigs[String(params.plugin_id)];
    if (!config) return problem(404, "no_config", "No settings", "This plugin has no settings.");
    const { values } = (await request.json()) as S["SetPluginConfigRequest"];
    if (typeof values.base_url === "string" && !/^https?:\/\//.test(values.base_url)) {
      return HttpResponse.json(
        {
          type: "about:blank",
          title: "Invalid settings",
          status: 400,
          code: "invalid_config",
          detail: "The plugin rejected the settings.",
          errors: [{ field: "base_url", message: "must be an http(s) URL" }],
        },
        { status: 400, headers: { "Content-Type": "application/problem+json" } },
      );
    }
    // Like the plugin's schema check: every store is an object with a URL.
    const stores = Array.isArray(values.stores) ? (values.stores as unknown[]) : [];
    const bad = stores.findIndex((store) => typeof store !== "object" || !store || !("url" in store));
    if (bad >= 0) {
      return problem(400, "invalid_config", "Invalid settings", `stores/${bad}: want an object with a url`);
    }
    // Secret fields come back empty; leaving them empty keeps the stored value.
    config.values = { ...values, api_token: "" };
    commit();
    // Like the server: check the plugin soon after, once it has applied the settings.
    const plugin = db().plugins.find((p) => p.id === String(params.plugin_id));
    const state = db();
    if (plugin) setTimeout(() => db() === state && checkPlugin(plugin), PLUGIN_RECHECK_MS);
    return json(config);
  }),

  // Sources

  op("get", "/sources/{source_id}/settings", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const settings = db().sourceSettings[String(params.source_id)];
    if (!settings) return problem(422, "unsupported", "No settings", "This source has no settings.");
    return json(settings);
  }),

  op("patch", "/sources/{source_id}/settings", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const settings = db().sourceSettings[String(params.source_id)];
    if (!settings) return problem(422, "unsupported", "No settings", "This source has no settings.");
    const { values } = (await request.json()) as { values: Record<string, unknown> };
    if (typeof values.mirror === "string" && values.mirror && !/^https?:\/\//.test(values.mirror)) {
      return problem(400, "invalid_request", "Invalid settings", "The source refused the mirror: not a web address.");
    }
    // Secrets left empty keep their value; they never come back.
    const next = { ...settings.values, ...values, account_token: "" };
    settings.values = next;
    commit();
    return json(settings);
  }),

  // Sources are an admin concern: users see them only on a work.
  op("get", "/sources", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const all = url.searchParams.get("all") === "true" && user.role === "admin";
    const lang = url.searchParams.get("lang");
    const pluginId = url.searchParams.get("plugin_id");
    const packageId = url.searchParams.get("package_id");
    const list = db().sources.filter((source) => {
      if (lang && source.lang !== lang) return false;
      if (pluginId && source.plugin_id !== pluginId) return false;
      if (packageId && source.package_id !== packageId) return false;
      if (all) return true;
      if (!source.enabled || !source.present) return false;
      return user.role === "admin" || user.grants.all_sources || user.grants.allowed_sources.includes(source.id);
    });
    return json<S["SourceList"]>({ sources: list });
  }),

  op("put", "/sources/{source_id}/health-check", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const d = db();
    const source = d.sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    const plugin = d.plugins.find((p) => p.id === source.plugin_id);
    if (!plugin?.capabilities.includes("health_checks")) {
      return problem(422, "unsupported", "Not supported", "This source's plugin has no health checks to turn off.");
    }
    const { enabled } = (await request.json()) as S["SetHealthCheckRequest"];
    const { checks_disabled: _, ...health } = source.health;
    source.health = enabled ? health : { ...health, checks_disabled: true };
    commit();
    return json(source);
  }),

  op("patch", "/sources/{source_id}", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = db().sources.find((s) => s.id === params.source_id);
    if (!source) return problem(404, "not_found", "Not found");
    source.enabled = ((await request.json()) as S["UpdateSourceRequest"]).enabled;
    // As the server does: the copies on a source turned off give way, and come back with it.
    for (const [workId, rows] of Object.entries(db().matching)) {
      const row = rows.find((r) => r.source.id === source.id);
      if (!row) continue;
      row.source = { ...row.source, enabled: source.enabled };
      emit("work.updated", { work_id: workId });
    }
    commit();
    return json(source);
  }),

  // Users

  op("get", "/users", () => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const users = [...db().users].sort((a, b) => a.username.localeCompare(b.username)).map(withAuthFlags);
    return json<S["UserList"]>({ users, next_page_token: "" });
  }),

  op("post", "/users", async ({ request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const body = (await request.json()) as S["CreateUserRequest"];
    const d = db();
    if (d.users.some((u) => u.username.toLowerCase() === body.username.toLowerCase())) {
      return problem(409, "username_taken", "Username taken", `"${body.username}" is taken.`);
    }
    const user: S["User"] = {
      id: newId(),
      username: body.username,
      display_name: body.display_name ?? "",
      role: body.role ?? "user",
      disabled: false,
      grants: { ...DEFAULT_GRANTS, ...body.grants },
      created_at: now(),
    };
    d.users.push(user);
    d.passwords[body.username.toLowerCase()] = body.password;
    commit();
    return json(withAuthFlags(user), 201);
  }),

  op("get", "/users/{id}", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const user = db().users.find((u) => u.id === params.id);
    return user ? json(withAuthFlags(user)) : problem(404, "not_found", "Not found");
  }),

  op("patch", "/users/{id}", async ({ params, request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    const user = d.users.find((u) => u.id === params.id);
    if (!user) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["UpdateUserRequest"];
    const demoting = (body.role !== undefined && body.role !== "admin") || body.disabled === true;
    if (demoting && user.id === admin.id) {
      return problem(
        409,
        "cannot_change_self",
        "Can't change yourself",
        "You can't disable or demote your own account.",
      );
    }
    const otherAdmins = d.users.filter((u) => u.role === "admin" && !u.disabled && u.id !== user.id);
    if (demoting && user.role === "admin" && otherAdmins.length === 0) {
      return problem(409, "last_admin", "Last admin", "Panelarr needs at least one enabled admin.");
    }
    if (body.display_name !== undefined) user.display_name = body.display_name;
    if (body.role !== undefined) user.role = body.role;
    if (body.disabled !== undefined) user.disabled = body.disabled;
    if (body.password !== undefined) d.passwords[user.username.toLowerCase()] = body.password;
    if (body.grants) user.grants = { ...user.grants, ...body.grants };
    commit();
    return json(withAuthFlags(user));
  }),

  op("delete", "/users/{id}", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    if (params.id === admin.id) {
      return problem(409, "cannot_change_self", "Can't delete yourself", "You can't delete your own account.");
    }
    const d = db();
    d.users = d.users.filter((u) => u.id !== params.id);
    d.identities = d.identities.filter((i) => i.user_id !== params.id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Invites

  op("get", "/invites", () => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const open = db().invites.filter((i) => Date.parse(i.expires_at) > Date.now());
    return json<S["InviteList"]>({ invites: open.map(({ token: _token, ...rest }) => rest) });
  }),

  op("post", "/invites", async ({ request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const body = (await request.json()) as S["CreateInviteRequest"];
    const created: MockInvite = {
      id: newId(),
      token: crypto.randomUUID().replaceAll("-", ""),
      role: body.role ?? "user",
      grants: { ...DEFAULT_GRANTS, ...body.grants },
      note: body.note ?? "",
      created_at: now(),
      expires_at: new Date(Date.now() + (body.expires_in_hours ?? 72) * 3_600_000).toISOString(),
    };
    db().invites.unshift(created);
    commit();
    const { token, ...invite } = created;
    return json<S["InviteCreated"]>({ invite, token }, 201);
  }),

  op("delete", "/invites/{id}", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    d.invites = d.invites.filter((i) => i.id !== params.id);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // The catalogue

  op("get", "/catalog/search", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const found = visibleCatalog(user, url).flatMap(([entry, i]) => {
      const title = entry.titles.find((t) => t.text.toLowerCase().includes(q));
      if (!title) return [];
      return [
        { entry: inLibrary(user, summary(entry, i)), ...(title.text !== entry.title ? { matched: title.text } : {}) },
      ];
    });
    const { items, next } = paginate(found, url);
    return json<S["CatalogSearchPage"]>({
      hits: items,
      next_page_token: next,
      total_size: found.length,
      no_providers: false,
    });
  }),

  op("get", "/catalog/browse", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    if (!db().meta.check.providers.length) {
      return json<S["CatalogPage"]>({ entries: [], next_page_token: "", no_providers: true });
    }
    const all = visibleCatalog(user, url).map(([entry, i]) => inLibrary(user, summary(entry, i)));
    const { items, next } = paginate(all, url);
    return json<S["CatalogPage"]>({
      entries: items,
      next_page_token: next,
      total_size: all.length,
      no_providers: false,
    });
  }),

  op("get", "/catalog/entries/{entry_id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const entry = CATALOG.find((e) => e.id === params.entry_id);
    if (!entry || !withinCeiling(entry.content_rating, user.grants.content_rating_ceiling)) {
      return problem(404, "not_found", "Not found");
    }
    const shown = inLibrary(user, entry);
    // Above the instance's limit, only an entry in one's library stays open.
    if (!withinLimit(entry.content_rating, db().catalogSettings) && !shown.library_work_id) {
      return problem(404, "not_found", "Not found");
    }
    return json(shown);
  }),

  op("get", "/catalog/entries/{entry_id}/cover", ({ params }) => {
    const i = CATALOG.findIndex((e) => e.id === params.entry_id);
    const entry = CATALOG[i];
    if (!entry) return problem(404, "not_found", "Not found");
    return new HttpResponse(coverSvg(entry, i), {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "max-age=86400" },
    });
  }),

  // The library (more with works and matching)

  op("get", "/library", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const q = (new URL(request.url).searchParams.get("q") ?? "").toLowerCase();
    const entries = libraryOf(user).filter((e) => !q || e.work.title.toLowerCase().includes(q));
    const { items, next } = paginate(entries, new URL(request.url));
    return json<S["LibraryPage"]>({ entries: items, next_page_token: next });
  }),

  op("post", "/library/matches", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const { expression } = (await request.json()) as S["LibraryMatchRequest"];
    // A browser test makes counting fail with this status, for as long as the flag is there.
    if (typeof sessionStorage !== "undefined") {
      const status = Number(sessionStorage.getItem("panelarr-mock-failing-matches"));
      if (status) {
        const refused = problem(status, status === 429 ? "busy" : "internal", "Counting failed");
        if (status === 429) refused.headers.set("Retry-After", "1");
        return refused;
      }
    }
    const fault = expression ? expressionFault(expression) : new ExpressionError("is required");
    if (fault) return expressionRefused("expression", fault);
    const test = compile(expression);
    const ids = libraryOf(user).flatMap((e) => (test(e) ? [e.work.id] : []));
    return json<S["LibraryMatches"]>({ work_ids: ids });
  }),

  op("post", "/library", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (user.role !== "admin" && !user.grants.may_add) {
      return problem(403, "grant_required", "Not allowed", "You may not add works.");
    }
    const body = (await request.json()) as S["AddToLibraryRequest"];
    const added = addToLibrary(user, body.entry_id, body.source);
    if (!added) return problem(404, "not_found", "Not found");
    commit();
    return json(added.entry, added.created ? 201 : 200);
  }),

  op("post", "/library/from-source", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (user.role !== "admin" && !user.grants.may_add) {
      return problem(403, "grant_required", "Not allowed", "You may not add works.");
    }
    const { without_entry: withoutEntry, ...ref } = (await request.json()) as S["AddFromSourceRequest"];
    const candidates = entryCandidates(ref.source_id, ref.key);
    const best = candidates[0];
    // Clear: the exact title with a shared author.
    if (best && best.score === 1 && best.authors_match) {
      const added = addToLibrary(user, best.entry.id, ref);
      commit();
      return json<S["AddFromSourceResult"]>({ added: true, ...(added ? { entry: added.entry } : {}), candidates: [] });
    }
    if (withoutEntry) {
      const added = addWithoutEntry(user, ref);
      if (!added) return problem(404, "not_found", "Not found");
      commit();
      return json<S["AddFromSourceResult"]>({ added: true, entry: added.entry, candidates: [] });
    }
    return json<S["AddFromSourceResult"]>({ added: false, candidates });
  }),

  op("put", "/library/{work_id}", ({ params }) => {
    const user = requireAdder();
    if (user instanceof Response) return user;
    const work = db().works.find((w) => w.id === params.work_id);
    if (!work || !workView(user, work.id)) return problem(404, "not_found", "Not found");
    const added = addWork(user, work);
    commit();
    return json(added.entry, added.created ? 201 : 200);
  }),

  op("delete", "/library/{work_id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    d.library = d.library.filter((e) => !(e.user_id === user.id && e.work_id === params.work_id));
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Works and matching

  op("get", "/works/{work_id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const view = workView(user, String(params.work_id));
    return view ? json(view) : problem(404, "not_found", "Not found");
  }),

  // Matching a series without metadata later

  op("get", "/works/{work_id}/entry", ({ params }) =>
    matching(params.work_id, (user, work) => json<S["WorkEntryState"]>(entryState(db(), user, work))),
  ),

  op("get", "/works/{work_id}/entry/preview", ({ params, request }) =>
    matching(params.work_id, (user, work) => {
      const entryId = new URL(request.url).searchParams.get("entry_id") ?? "";
      const plan = previewEntry(db(), user, work, entryId);
      return isRefusal(plan) ? refused(plan) : json<S["WorkEntryPreview"]>(plan);
    }),
  ),

  op("put", "/works/{work_id}/entry", async ({ params, request }) => {
    const body = (await request.json()) as S["SetWorkEntryRequest"];
    return matching(params.work_id, (user, work) => {
      const result = setEntry(db(), user, work, body);
      if (isRefusal(result)) return refused(result);
      commit();
      return json<S["WorkEntryResult"]>(result);
    });
  }),

  op("delete", "/works/{work_id}/entry", ({ params, request }) =>
    matching(params.work_id, (user, work) => {
      const force = new URL(request.url).searchParams.get("force") === "true";
      const refusal = takeBack(db(), user, work, force);
      if (refusal) return refused(refusal);
      commit();
      return new HttpResponse(null, { status: 204 });
    }),
  ),

  op("put", "/works/{work_id}/entry/rejected/{entry_id}", ({ params }) =>
    matching(params.work_id, (_, work) => {
      const refusal = rejectEntry(db(), work, String(params.entry_id));
      if (refusal) return refused(refusal);
      commit();
      return new HttpResponse(null, { status: 204 });
    }),
  ),

  op("delete", "/works/{work_id}/entry/rejected/{entry_id}", ({ params }) =>
    matching(params.work_id, (_, work) => {
      const list = db().entryRejected[work.id] ?? [];
      db().entryRejected[work.id] = list.filter((id) => id !== params.entry_id);
      emit("work.updated", { work_id: work.id });
      commit();
      return new HttpResponse(null, { status: 204 });
    }),
  ),

  op("get", "/system/entry-matches", ({ request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const { items, next } = paginate(waitingMatches(db()), new URL(request.url));
    return json<S["EntryMatchList"]>({ matches: items, next_page_token: next });
  }),

  op("get", "/works/{work_id}/cover", ({ params }) => {
    const work = db().works.find((w) => w.id === params.work_id);
    const i = CATALOG.findIndex((e) => e.id === work?.entry_id);
    const entry = CATALOG[i];
    if (!entry) return problem(404, "not_found", "Not found");
    return new HttpResponse(coverSvg(entry, i), { headers: { "Content-Type": "image/svg+xml" } });
  }),

  op("post", "/works/{work_id}/match", async ({ params, request }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const rows = db().matching[String(params.work_id)];
    if (!rows) return problem(404, "not_found", "Not found");
    const text = await request.text();
    const force = text ? ((JSON.parse(text) as S["MatchWorkRequest"]).force ?? false) : false;
    for (const row of rows) {
      if (row.attached && !force) continue;
      row.status = "pending";
      delete row.message;
      row.candidates = row.candidates.filter((c) => c.state === "rejected");
    }
    emit("work.updated", { work_id: String(params.work_id) });
    commit();
    return json<S["TaskRef"]>({ task_id: newId() }, 202);
  }),

  op("post", "/works/{work_id}/series", async ({ params, request }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    const body = (await request.json()) as S["AttachSeriesRequest"];
    const ref = body.url
      ? resolveUrl(body.url)
      : body.source_id && body.key
        ? { source_id: body.source_id, key: body.key, best_effort: false }
        : undefined;
    if (!ref) return problem(404, "not_found", "Not found", "No plugin recognises that URL.");
    const attached = attachSeries(workId, ref, body.url ? "url" : "manual", ref.best_effort);
    if (!attached) return problem(404, "not_found", "Not found", "That series isn't on the source.");
    commit();
    return json(attached, 201);
  }),

  op("patch", "/works/{work_id}/series/{series_id}", async ({ params, request }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const series = findSeries(String(params.work_id), String(params.series_id));
    if (!series) return problem(404, "not_found", "Not found");
    series.priority = ((await request.json()) as S["UpdateWorkSeriesRequest"]).priority;
    emit("work.updated", { work_id: String(params.work_id) });
    commit();
    return json(series);
  }),

  op("post", "/works/{work_id}/series/{series_id}/attach", ({ params }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const series = findSeries(String(params.work_id), String(params.series_id));
    if (!series) return problem(404, "not_found", "Not found");
    const attached = attachSeries(String(params.work_id), { source_id: series.source_id, key: series.key }, "manual");
    commit();
    return attached ? json(attached) : problem(404, "not_found", "Not found");
  }),

  op("post", "/works/{work_id}/series/{series_id}/detach", ({ params }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    const row = db().matching[workId]?.find(
      (r) => r.attached?.id === params.series_id || r.candidates.some((c) => c.id === params.series_id),
    );
    if (!row) return problem(404, "not_found", "Not found");
    let rejected: S["MatchSeries"] | undefined;
    const attached = row.attached;
    if (attached && attached.id === params.series_id) {
      const gone: S["MatchSeries"] = { ...attached, state: "rejected" };
      rejected = gone;
      delete row.attached;
      row.candidates = [gone, ...row.candidates];
      row.status = row.candidates.some((c) => c.state === "candidate") ? "candidates" : "no_match";
    } else {
      row.candidates = row.candidates.map((c) => {
        if (c.id !== params.series_id) return c;
        const gone: S["MatchSeries"] = { ...c, state: "rejected" };
        rejected = gone;
        return gone;
      });
    }
    refreshAttachedCount(workId);
    emit("work.updated", { work_id: workId });
    commit();
    return rejected ? json(rejected) : problem(404, "not_found", "Not found");
  }),

  // Chapters

  op("get", "/works/{work_id}/chapters", ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const workId = workView(user, String(params.work_id))?.id;
    if (!workId) return problem(404, "not_found", "Not found");
    const url = new URL(request.url);
    const bookmarked = url.searchParams.get("bookmarked");
    const chapters = unifiedChapters(db(), workId, user.id)
      .map((c) => c.chapter)
      .filter((c) => bookmarked === null || c.bookmarked === (bookmarked === "true"));
    if (url.searchParams.get("order") === "desc") chapters.reverse();
    return json<S["ChapterList"]>({ chapters });
  }),

  op("get", "/works/{work_id}/bookmarks", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    if (!workView(user, workId)) return problem(404, "not_found", "Not found");
    return json<S["BookmarkList"]>({ chapter_ids: bookmarksOf(user.id, workId) });
  }),

  op("post", "/works/{work_id}/bookmarks", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    if (!workView(user, workId)) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["SetBookmarksRequest"];
    const known = new Set(unifiedChapters(db(), workId, user.id).map((c) => c.chapter.id));
    if (body.chapter_ids.some((id) => !known.has(id)))
      return problem(404, "not_found", "Not found", "No such chapter.");
    const d = db();
    if (!d.bookmarks[user.id]) d.bookmarks[user.id] = {};
    const mine = d.bookmarks[user.id] as Record<string, string[]>;
    const before = mine[workId] ?? [];
    mine[workId] = body.bookmarked
      ? [...before, ...body.chapter_ids.filter((id) => !before.includes(id))]
      : before.filter((id) => !body.chapter_ids.includes(id));
    commit();
    emit("bookmarks.changed", { work_id: workId });
    return json<S["BookmarkList"]>({ chapter_ids: mine[workId] });
  }),

  op("get", "/works/{work_id}/chapters/{chapter_id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    // Old IDs of joined works and chapters answer with the ones that stayed.
    const workId = db().joinedInto[String(params.work_id)] ?? String(params.work_id);
    const chapterId = db().chapterAliases[String(params.chapter_id)] ?? params.chapter_id;
    const found = unifiedChapters(db(), workId, user.id).find((c) => c.chapter.id === chapterId);
    return found ? json<S["ChapterDetail"]>(found) : problem(404, "not_found", "Not found");
  }),

  op("put", "/works/{work_id}/chapters/{chapter_id}/pin", async ({ params, request }) => {
    const user = requireMatcher();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    const chapterId = String(params.chapter_id);
    const { variant_id } = (await request.json()) as S["PinVariantRequest"];
    const d = db();
    d.pins[workId] ??= {};
    const pins = d.pins[workId];
    // A file already downloaded keeps the copy it was made from.
    const before = unifiedChapters(d, workId, user.id).find((c) => c.chapter.id === chapterId)?.chapter;
    if (before?.downloaded && before.chosen) {
      d.fileCopies ??= {};
      d.fileCopies[chapterId] ??= before.chosen.id;
    }
    if (variant_id) pins[chapterId] = variant_id;
    else delete pins[chapterId];
    const found = unifiedChapters(d, workId, user.id).find((c) => c.chapter.id === chapterId);
    if (!found) return problem(404, "not_found", "Not found");
    if (variant_id && !found.variants.some((v) => v.id === variant_id))
      return problem(400, "invalid_request", "Unknown copy");
    emit("work.updated", { work_id: workId });
    commit();
    return json<S["ChapterDetail"]>(found);
  }),

  op("get", "/works/{work_id}/series/{series_id}/chapters", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const list = seriesChapters(db(), String(params.work_id), String(params.series_id));
    return list ? json(list) : problem(404, "not_found", "Not found");
  }),

  op("post", "/works/{work_id}/refresh", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const workId = String(params.work_id);
    const d = db();
    const attached = (d.matching[workId] ?? []).filter((r) => r.attached).length;
    // The check "finds" the newest chapter again, so the new badge can be seen.
    const newest = unifiedChapters(d, workId, user.id)
      .filter((c) => !c.chapter.extra)
      .at(-1);
    if (newest) {
      for (const entry of d.library.filter((e) => e.work_id === workId)) {
        d.fresh[entry.user_id] ??= {};
        const fresh = d.fresh[entry.user_id] as Record<string, string[]>;
        fresh[workId] = [...new Set([...(fresh[workId] ?? []), newest.chapter.id])];
        entry.new_chapters = fresh[workId].length;
      }
      d.appeared ??= {};
      d.appeared[newest.chapter.id] = now();
      emit("chapters.new", { work_id: workId, new: 1 });
    }
    commit();
    return json<S["RefreshQueued"]>({ queued: attached }, 202);
  }),

  op("post", "/library/{work_id}/seen", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    const workId = String(params.work_id);
    if (d.fresh[user.id]) delete d.fresh[user.id]?.[workId];
    const entry = d.library.find((e) => e.user_id === user.id && e.work_id === workId);
    if (entry) entry.new_chapters = 0;
    emit("library.changed", { work_id: workId });
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Progress

  op("get", "/works/{work_id}/progress", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const asked = String(params.work_id);
    const chapters = unifiedChapters(db(), db().joinedInto[asked] ?? asked, user.id).map((c) => c.chapter);
    const mine = db().progress[user.id] ?? {};
    const ids = new Set(chapters.map((c) => c.id));
    const continueId = continueChapter(chapters, mine);
    return json<S["WorkProgress"]>({
      chapters: Object.values(mine).filter((p) => ids.has(p.chapter_id)),
      ...(continueId ? { continue_chapter_id: continueId } : {}),
    });
  }),

  op("post", "/works/{work_id}/progress", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const { chapter_ids, read } = (await request.json()) as S["MarkReadRequest"];
    const d = db();
    d.progress[user.id] ??= {};
    const mine = d.progress[user.id] as Record<string, S["ChapterProgress"]>;
    for (const id of chapter_ids) {
      if (read)
        mine[id] = {
          chapter_id: id,
          page: mine[id]?.pages ? (mine[id]?.pages ?? 1) - 1 : 0,
          ...(mine[id]?.pages ? { pages: mine[id]?.pages } : {}),
          completed: true,
          updated_at: now(),
        };
      else delete mine[id];
    }
    emit("progress.synced", { work_id: String(params.work_id) });
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // The reader

  op("get", "/chapters/{chapter_id}/pages", ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const found = findChapter(user, String(params.chapter_id));
    if (!found) return problem(404, "not_found", "Not found");
    const { work, list, index } = found;
    const { chapter, variants } = list[index] as { chapter: S["UnifiedChapter"]; variants: S["ChapterVariant"][] };
    const variantId = new URL(request.url).searchParams.get("variant_id");
    // A downloaded chapter is read from its file, whichever copy is chosen since.
    const held = chapter.downloaded && !variantId ? db().fileCopies?.[chapter.id] : undefined;
    const wanted = variantId ?? held;
    const variant = variants.find((v) => v.id === wanted) ?? chapter.chosen ?? variants[0];
    if (!variant) return problem(404, "no_copy", "No copy", "No source you may use has this chapter.");
    // As the server does: the copy read is given as the chosen one, and page addresses name what
    // they show: the file, a copy asked for by name (read from its source), or the copy picked.
    const origin = chapter.downloaded && !variantId ? "file" : "source";
    const shown =
      origin === "file"
        ? `file=${db().fileIds?.[chapter.id] ?? chapter.id}`
        : `${variantId ? "variant_id" : "copy"}=${variant.id}`;
    const progress = db().progress[user.id]?.[chapter.id];
    const prev = list[index - 1]?.chapter.id;
    const next = list[index + 1]?.chapter.id;
    return json<S["ChapterPages"]>({
      work_id: work.id,
      chapter: { ...chapter, chosen: variant },
      variant,
      origin,
      pages: Array.from({ length: pageCount(chapter, variant.source_id) }, (_, i) => ({
        index: i,
        url: `/api/v1/chapters/${chapter.id}/pages/${i}?${shown}`,
      })),
      ...(prev ? { prev_chapter_id: prev } : {}),
      ...(next ? { next_chapter_id: next } : {}),
      ...(progress ? { progress } : {}),
    });
  }),

  op("get", "/chapters/{chapter_id}/pages/{index}", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const found = findChapter(user, String(params.chapter_id));
    const chapter = found?.list[found.index]?.chapter;
    if (!found || !chapter) return problem(404, "not_found", "Not found");
    const strip = ["manhwa", "manhua", "webtoon"].includes(found.work.type ?? "");
    // A browser test can ask for one page not to load, for this tab.
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem("panelarr-mock-broken-page") === params.index) {
      return problem(404, "not_found", "Not found");
    }
    // Or for one page to be held back until the test lets it go. It then comes narrower than the
    // space kept for it, as real pages can.
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem("panelarr-mock-held-page") === params.index) {
      while (sessionStorage.getItem("panelarr-mock-held-page") === params.index) await delay(50);
      return new HttpResponse(
        '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="1150"><rect width="500" height="1150" fill="#888"/></svg>',
        { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } },
      );
    }
    const slow = db().slowPages === true;
    if (slow) await delay(100 + Math.floor(Math.random() * 1400));
    const query = new URL(request.url).searchParams;
    const held = query.has("file") ? db().fileCopies?.[chapter.id] : undefined;
    const asked = query.get("variant_id") ?? query.get("copy") ?? held;
    const source =
      found.list[found.index]?.variants.find((v) => v.id === asked)?.source_name ?? chapter.chosen?.source_name;
    return new HttpResponse(pageSvg(chapter, Number(params.index), strip, slow, source), {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=3600" },
    });
  }),

  op("put", "/chapters/{chapter_id}/progress", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    // A save meant for the session before this one (someone signed in since, in another tab).
    if (!ownsSession(user, request))
      return problem(403, "csrf_failed", "Forbidden", "Send the CSRF token in the X-CSRF-Token header.");
    const found = findChapter(user, String(params.chapter_id));
    if (!found) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["SetProgressRequest"];
    const d = db();
    d.progress[user.id] ??= {};
    const mine = d.progress[user.id] as Record<string, S["ChapterProgress"]>;
    const id = found.list[found.index]?.chapter.id ?? String(params.chapter_id);
    const completed =
      body.completed ??
      (body.pages !== undefined && body.page >= body.pages - 1 ? true : (mine[id]?.completed ?? false));
    mine[id] = {
      chapter_id: id,
      page: body.page,
      ...(body.pages ? { pages: body.pages } : {}),
      completed,
      updated_at: now(),
    };
    emit("progress.synced", { work_id: found.work.id, chapter_id: id, page: body.page, completed });
    commit();
    return json(mine[id]);
  }),

  op("get", "/me/history", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const perSeries = url.searchParams.get("per") === "series";
    const onlyWork = url.searchParams.get("work_id");
    const q = url.searchParams.get("q")?.toLowerCase();
    const mine = db().progress[user.id] ?? {};
    const hidden = db().historyHidden[user.id];
    let items: S["HistoryItem"][] = [];
    for (const p of Object.values(mine)) {
      const found = findChapter(user, p.chapter_id);
      const entry = found?.list[found.index];
      const chapter = entry?.chapter;
      if (!found || !chapter) continue;
      if (onlyWork && found.work.id !== onlyWork) continue;
      if (q && !found.work.title.toLowerCase().includes(q)) continue;
      // Taken out of view: what was read up to then.
      const cutoff = [hidden?.all, hidden?.works[found.work.id]].filter(Boolean).sort().at(-1);
      if (cutoff && p.updated_at <= cutoff) continue;
      const resume = continueChapter(
        found.list.map((c) => c.chapter),
        mine,
      );
      items.push({
        work_id: found.work.id,
        work_title: found.work.title,
        ...(found.work.cover_url ? { work_cover_url: found.work.cover_url } : {}),
        chapter_id: chapter.id,
        ...(chapter.number !== undefined ? { chapter_number: chapter.number } : {}),
        chapter_title: chapter.title,
        ...(chapter.display_title !== undefined ? { chapter_display_title: chapter.display_title } : {}),
        ...(chapter.volume !== undefined ? { chapter_volume: chapter.volume } : {}),
        page: p.page,
        ...(p.pages ? { pages: p.pages } : {}),
        completed: p.completed,
        updated_at: p.updated_at,
        ...(resume ? { continue_chapter_id: resume } : {}),
      });
    }
    items.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (perSeries) items = items.filter((item, i) => items.findIndex((o) => o.work_id === item.work_id) === i);
    const { items: page, next } = paginate(items, url);
    return json<S["HistoryPage"]>({ items: page, next_page_token: next });
  }),

  // The updates feed: the newest chapters of the works in the user's library, as an update
  // check found them (here: the last few of each, spread over the past days).
  op("get", "/me/updates", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    const mine = d.progress[user.id] ?? {};
    const items: S["UpdateItem"][] = [];
    d.library
      .filter((entry) => entry.user_id === user.id)
      .forEach((entry, w) => {
        const work = d.works.find((x) => x.id === entry.work_id);
        if (!work) return;
        const list = unifiedChapters(d, work.id, user.id).filter((c) => c.chapter.number !== undefined);
        list
          .slice(-4)
          .reverse()
          .forEach(({ chapter }, i) => {
            const progress = mine[chapter.id];
            const download = d.tasks.find(
              (t) =>
                t.kind === "download.chapter" &&
                t.payload.chapter_id === chapter.id &&
                (t.state === "queued" || t.state === "running"),
            );
            items.push({
              chapter_id: chapter.id,
              work_id: work.id,
              work_title: work.title,
              ...(work.cover_url ? { work_cover_url: work.cover_url } : {}),
              ...(chapter.number !== undefined ? { chapter_number: chapter.number } : {}),
              ...(chapter.volume ? { chapter_volume: chapter.volume } : {}),
              chapter_title: chapter.title,
              chapter_display_title: chapter.display_title ?? "",
              // Two a day per work, newest first.
              appeared_at: new Date(Date.now() - (Math.floor(i / 2) * 24 + w * 3 + (i % 2)) * 3_600_000).toISOString(),
              new: !progress,
              read: progress?.completed ?? false,
              ...(progress ? { page: progress.page, ...(progress.pages ? { pages: progress.pages } : {}) } : {}),
              download_state: chapter.downloaded
                ? "downloaded"
                : download
                  ? download.state === "running"
                    ? "downloading"
                    : "queued"
                  : "none",
            });
          });
      });
    items.sort((a, b) => b.appeared_at.localeCompare(a.appeared_at));
    const { items: page, next } = paginate(items, new URL(request.url));
    return json<S["UpdatesPage"]>({ items: page, next_page_token: next });
  }),

  op("delete", "/me/history", () => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    d.historyHidden[user.id] = { all: now(), works: d.historyHidden[user.id]?.works ?? {} };
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("delete", "/me/history/{work_id}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (!workView(user, String(params.work_id))) return problem(404, "not_found", "Not found");
    const d = db();
    const hidden = d.historyHidden[user.id] ?? { works: {} };
    hidden.works[String(params.work_id)] = now();
    d.historyHidden[user.id] = hidden;
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/me/reader-settings", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const mine = db().readerSettings[user.id] ?? {};
    const sourceId = url.searchParams.get("source_id");
    const workId = url.searchParams.get("work_id");
    const global = mine.global;
    const source = sourceId ? mine[`source:${sourceId}`] : undefined;
    const work = workId ? mine[`work:${workId}`] : undefined;
    return json<S["ReaderSettings"]>({
      ...(global ? { global } : {}),
      ...(source ? { source } : {}),
      ...(work ? { work } : {}),
      effective: { ...global, ...source, ...work },
    });
  }),

  op("put", "/me/reader-settings/{scope}", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const d = db();
    d.readerSettings[user.id] ??= {};
    (d.readerSettings[user.id] as Record<string, Record<string, unknown>>)[String(params.scope)] =
      (await request.json()) as Record<string, unknown>;
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("delete", "/me/reader-settings/{scope}", ({ params }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    delete db().readerSettings[user.id]?.[String(params.scope)];
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("get", "/me/preferences", () => {
    const user = requireUser();
    if (user instanceof Response) return user;
    return json(db().preferences[user.id] ?? {});
  }),

  op("put", "/me/preferences", async ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    db().preferences[user.id] = (await request.json()) as Record<string, unknown>;
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Downloads

  op("post", "/works/{work_id}/downloads", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (user.role !== "admin" && !user.grants.may_download) {
      return problem(403, "grant_required", "Not allowed", "You may not download.");
    }
    const workId = String(params.work_id);
    const work = workView(user, workId);
    if (!work) return problem(404, "not_found", "Not found");
    const body = (await request.json()) as S["DownloadChaptersRequest"];
    const d = db();
    const all = unifiedChapters(d, workId, user.id).map((c) => c.chapter);
    const mine = d.progress[user.id] ?? {};
    const picked = body.chapter_ids
      ? all.filter((c) => body.chapter_ids?.includes(c.id))
      : body.scope === "unread"
        ? all.filter((c) => !mine[c.id]?.completed)
        : all;
    const result = { queued: 0, downloaded: 0, unavailable: 0 };
    for (const chapter of picked) {
      if (!chapter.available) {
        result.unavailable += 1;
        continue;
      }
      const outcome = queueDownload(d, { id: chapter.id, title: chapter.title, number: chapter.number }, work, user.id);
      if (outcome === "queued") result.queued += 1;
      if (outcome === "downloaded") result.downloaded += 1;
    }
    commit();
    return json<S["DownloadsQueued"]>(result, 202);
  }),

  op("get", "/downloads", ({ request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const url = new URL(request.url);
    const everyone = url.searchParams.get("all") === "true" && user.role === "admin";
    const state = url.searchParams.get("state");
    const items = db()
      .tasks.filter(
        (t) => t.kind === "download.chapter" && (everyone || t.created_by === user.id) && (!state || t.state === state),
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(downloadItem)
      .filter((item): item is S["DownloadItem"] => item !== undefined);
    const { items: page, next } = paginate(items, url);
    return json<S["DownloadPage"]>({ items: page, next_page_token: next });
  }),

  op("put", "/library/{work_id}/auto-download", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (user.role !== "admin" && !user.grants.may_download) {
      return problem(403, "grant_required", "Not allowed", "You may not download.");
    }
    const entry = db().library.find((e) => e.user_id === user.id && e.work_id === params.work_id);
    if (!entry) return problem(404, "not_found", "Not in your library");
    entry.auto_download = ((await request.json()) as S["AutoDownloadRequest"]).enabled;
    emit("library.changed", { work_id: String(params.work_id) });
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("delete", "/chapters/{chapter_id}/file", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    const id = String(params.chapter_id);
    if (!d.downloaded.includes(id)) return problem(404, "not_found", "Not downloaded");
    d.downloaded = d.downloaded.filter((c) => c !== id);
    const storage = d.storages.find((s) => s.default);
    if (storage && storage.files > 0) storage.files -= 1;
    const found = findChapter(admin, id);
    if (found) emit("work.updated", { work_id: found.work.id });
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  // Storage

  op("get", "/storages", () => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const list = [...db().storages].sort((a, b) => Number(b.default) - Number(a.default));
    return json<S["StorageList"]>({ storages: list });
  }),

  op("post", "/storages", async ({ request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const body = (await request.json()) as S["CreateStorageRequest"];
    const d = db();
    if (d.storages.some((s) => s.id === body.id))
      return problem(409, "storage_exists", "ID taken", `A storage "${body.id}" exists.`);
    const failed = storageCheck(body.kind, body);
    if (failed) return problem(422, "storage_check_failed", "The storage check failed", failed);
    const { secret_key, ...settings } = body;
    const created: S["StorageInfo"] = {
      ...settings,
      name: body.name ?? body.id,
      default: false,
      has_secret: !!secret_key,
      files: 0,
    };
    d.storages.push(created);
    commit();
    return json(created, 201);
  }),

  op("patch", "/storages/{storage_id}", async ({ params, request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    const storage = d.storages.find((s) => s.id === params.storage_id);
    if (!storage) return problem(404, "not_found", "Not found");
    const { default: makeDefault, secret_key, ...change } = (await request.json()) as S["UpdateStorageRequest"];
    const failed = storageCheck(storage.kind, { ...storage, ...change });
    if (failed) return problem(422, "storage_check_failed", "The storage check failed", failed);
    Object.assign(storage, change);
    if (secret_key) storage.has_secret = true;
    if (makeDefault) for (const s of d.storages) s.default = s.id === storage.id;
    commit();
    return json(storage);
  }),

  op("delete", "/storages/{storage_id}", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    const storage = d.storages.find((s) => s.id === params.storage_id);
    if (!storage) return problem(404, "not_found", "Not found");
    if (storage.default)
      return problem(409, "storage_default", "The default storage", "Make another storage the default first.");
    if (storage.files > 0)
      return problem(
        409,
        "storage_in_use",
        "Files are on it",
        `Move its ${storage.files} files to another storage first.`,
      );
    d.storages = d.storages.filter((s) => s !== storage);
    commit();
    return new HttpResponse(null, { status: 204 });
  }),

  op("post", "/storages/{storage_id}/test", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const storage = db().storages.find((s) => s.id === params.storage_id);
    if (!storage) return problem(404, "not_found", "Not found");
    const failed = storageCheck(storage.kind, storage);
    return json<S["StorageTest"]>(failed ? { ok: false, error: failed } : { ok: true });
  }),

  op("post", "/storages/{storage_id}/move", async ({ params, request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const d = db();
    const from = d.storages.find((s) => s.id === params.storage_id);
    const { to } = (await request.json()) as S["MoveStorageRequest"];
    const target = d.storages.find((s) => s.id === to);
    if (!from || !target) return problem(404, "not_found", "Not found");
    target.files += from.files;
    from.files = 0;
    commit();
    return json<S["TaskRef"]>({ task_id: newId() }, 202);
  }),

  // Searching the sources for something to add

  op("get", "/search/sources", () => {
    const user = requireAdder();
    if (user instanceof Response) return user;
    return json<S["SearchSourceList"]>({
      sources: searchableSources(user).map(({ id, name, lang, icon_url, health }) => ({
        id,
        name,
        lang,
        health,
        ...(icon_url ? { icon_url } : {}),
      })),
    });
  }),

  op("post", "/search/sources/{source_id}", async ({ params, request }) => {
    const user = requireAdder();
    if (user instanceof Response) return user;
    const source = searchableSource(user, String(params.source_id));
    if (source instanceof Response) return source;
    const body = (await request.json()) as S["SearchSourceRequest"];
    if (source.health.status === "failing") {
      return problem(502, "source_failed", "The source failed", source.health.message ?? "The source failed.");
    }
    const found = searchSeries(source.id, body.query).map((series) => marked(user, source.id, series));
    return json(seriesPage(found, String(body.page ?? 1)));
  }),

  op("get", "/search/sources/{source_id}/series", ({ params, request }) => {
    const user = requireAdder();
    if (user instanceof Response) return user;
    const source = searchableSource(user, String(params.source_id));
    if (source instanceof Response) return source;
    const key = new URL(request.url).searchParams.get("key") ?? "";
    const series = sourceSeries(source.id, seriesIndex(key));
    if (!series) return problem(404, "not_found", "Not found");
    return json<S["SearchSeries"]>({
      series: marked(user, source.id, series),
      chapters: sourceChapters(source.id, seriesIndex(key)),
    });
  }),

  // Browsing sources

  op("get", "/sources/{source_id}/popular", ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    const series = listSeries(source.id).map((s) => sourceCovered(source.id, s));
    return json(seriesPage(series, new URL(request.url).searchParams.get("page")));
  }),

  op("get", "/sources/{source_id}/image", ({ request }) => {
    const faults = db().coverFaults;
    const ref = new URL(request.url).searchParams.get("ref") ?? "";
    const i = seriesIndex(ref);
    const entry = CATALOG[i];
    if (!faults || !entry) return problem(404, "not_found", "Not found");
    const asked = faults.asked[ref] ?? 0;
    faults.asked[ref] = asked + 1;
    if (asked < faults.refuse || faults.dead.includes(ref)) {
      const refused = problem(429, "source_busy", "The source is busy", "no turn for the cover");
      refused.headers.set("Retry-After", "1");
      return refused;
    }
    return new HttpResponse(coverSvg(entry, i), {
      headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=604800" },
    });
  }),

  op("get", "/sources/{source_id}/latest", ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    if (!source.capabilities.includes("latest"))
      return problem(422, "unsupported", "Not supported", "This source has no latest list.");
    return json(seriesPage([...listSeries(source.id)].reverse(), new URL(request.url).searchParams.get("page")));
  }),

  // Searching one of a work's sources to fix its match: for users who may fix matches.
  op("post", "/works/{work_id}/sources/{source_id}/search", async ({ params, request }) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    if (user.role !== "admin" && !user.grants.may_manage_matches) {
      return problem(403, "grant_required", "Not allowed", "You may not fix matches.");
    }
    if (!workView(user, String(params.work_id))) return problem(404, "not_found", "Not found", "No such work.");
    const source = usableSource(user, String(params.source_id));
    if (source instanceof Response) return source;
    const body = (await request.json()) as S["SourceSearchRequest"];
    const q = (body.query ?? "").toLowerCase();
    const row = (db().matching[String(params.work_id)] ?? []).find((r) => r.source.id === source.id);
    const known = [...(row?.attached ? [row.attached] : []), ...(row?.candidates ?? [])];
    const found = listSeries(source.id)
      .filter((series) => series.title.toLowerCase().includes(q))
      .map((series) => {
        const match = known.find((m) => m.key === series.key);
        return match ? { ...series, match: { series_id: match.id, state: match.state } } : series;
      });
    return json(seriesPage(found, String(body.page ?? 1)));
  }),

  op("post", "/sources/{source_id}/search", async ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    const body = (await request.json()) as S["SourceSearchRequest"];
    const q = (body.query ?? "").toLowerCase();
    const found = listSeries(source.id).filter((series) => series.title.toLowerCase().includes(q));
    return json(seriesPage(found, String(body.page ?? 1)));
  }),

  op("get", "/sources/{source_id}/filters", ({ params }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    return json(FILTERS);
  }),

  op("get", "/sources/{source_id}/series", ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    const series = sourceSeries(source.id, seriesIndex(new URL(request.url).searchParams.get("key") ?? ""));
    return series ? json(series) : problem(404, "not_found", "Not found");
  }),

  op("get", "/sources/{source_id}/chapters", ({ params, request }) => {
    const user = requireAdmin();
    if (user instanceof Response) return user;
    const source = browsableSource(String(params.source_id));
    if (source instanceof Response) return source;
    const i = seriesIndex(new URL(request.url).searchParams.get("key") ?? "");
    if (!sourceSeries(source.id, i)) return problem(404, "not_found", "Not found");
    return json<S["SourceChapterList"]>({ chapters: sourceChapters(source.id, i) });
  }),

  // Jobs

  op("get", "/jobs", () => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : listJobs(db());
  }),

  op("get", "/jobs/{job_id}", ({ params }) => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : getJob(db(), String(params.job_id));
  }),

  op("get", "/jobs/{job_id}/runs", ({ params, request }) => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : listRuns(db(), String(params.job_id), request);
  }),

  op("post", "/jobs/{job_id}/run", async ({ params, request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    return runJob(db(), String(params.job_id), request, admin.username, "current_run_id");
  }),

  op("get", "/job-runs/{run_id}", ({ params }) => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : getRun(db(), String(params.run_id));
  }),

  op("post", "/job-runs/{run_id}/cancel", ({ params }) => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : cancelRun(db(), String(params.run_id), admin.username);
  }),

  // The metadata service's jobs (no events: the app polls)

  op("get", "/system/meta/jobs", () => {
    const store = metaJobStore();
    return store instanceof Response ? store : listJobs(store);
  }),

  op("get", "/system/meta/jobs/{job_id}", ({ params }) => {
    const store = metaJobStore();
    return store instanceof Response ? store : getJob(store, String(params.job_id));
  }),

  op("get", "/system/meta/jobs/{job_id}/runs", ({ params, request }) => {
    const store = metaJobStore();
    return store instanceof Response ? store : listRuns(store, String(params.job_id), request);
  }),

  op("post", "/system/meta/jobs/{job_id}/run", async ({ params, request }) => {
    const store = metaJobStore();
    if (store instanceof Response) return store;
    return runJob(store, String(params.job_id), request, `panelarr (${currentUser()?.username})`, "current_run_id");
  }),

  op("get", "/system/meta/job-runs/{run_id}", ({ params }) => {
    const store = metaJobStore();
    return store instanceof Response ? store : getRun(store, String(params.run_id));
  }),

  op("post", "/system/meta/job-runs/{run_id}/cancel", ({ params }) => {
    const store = metaJobStore();
    return store instanceof Response ? store : cancelRun(store, String(params.run_id), "panelarr");
  }),

  // A plugin's jobs (plugins with the jobs capability; no events: the app polls)

  op("get", "/plugins/{plugin_id}/jobs", ({ params }) => {
    const store = pluginJobStore(String(params.plugin_id));
    return store instanceof Response ? store : listJobs(store);
  }),

  op("get", "/plugins/{plugin_id}/jobs/{job_id}", ({ params }) => {
    const store = pluginJobStore(String(params.plugin_id));
    return store instanceof Response ? store : getJob(store, String(params.job_id));
  }),

  op("get", "/plugins/{plugin_id}/jobs/{job_id}/runs", ({ params, request }) => {
    const store = pluginJobStore(String(params.plugin_id));
    return store instanceof Response ? store : listRuns(store, String(params.job_id), request);
  }),

  op("post", "/plugins/{plugin_id}/jobs/{job_id}/run", async ({ params, request }) => {
    const store = pluginJobStore(String(params.plugin_id));
    if (store instanceof Response) return store;
    return runJob(store, String(params.job_id), request, currentUser()?.username, "current_run");
  }),

  op("get", "/plugins/{plugin_id}/job-runs/{run_id}", ({ params }) => {
    const store = pluginJobStore(String(params.plugin_id));
    return store instanceof Response ? store : getRun(store, String(params.run_id));
  }),

  op("post", "/plugins/{plugin_id}/job-runs/{run_id}/cancel", ({ params }) => {
    const store = pluginJobStore(String(params.plugin_id));
    return store instanceof Response ? store : cancelRun(store, String(params.run_id), currentUser()?.username);
  }),

  // The task queue

  op("get", "/tasks", ({ request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind");
    const state = url.searchParams.get("state");
    const tasks = [...db().tasks]
      .filter((t) => (!kind || t.kind === kind) && (!state || t.state === state))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const { items, next } = paginate(tasks, url);
    return json<S["TaskList"]>({ tasks: items, next_page_token: next });
  }),

  op("get", "/tasks/{task_id}", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const task = db().tasks.find((t) => t.id === params.task_id);
    return task ? json(task) : problem(404, "not_found", "Not found");
  }),

  op("post", "/tasks/{task_id}/cancel", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const task = db().tasks.find((t) => t.id === params.task_id);
    if (!task) return problem(404, "not_found", "Not found");
    if (task.state !== "queued" && task.state !== "running") return problem(409, "task_finished", "Already finished");
    task.state = "cancelled";
    task.finished_at = now();
    delete task.progress;
    taskEvent("task.updated", task);
    commit();
    return json(task);
  }),

  op("post", "/tasks/{task_id}/retry", ({ params }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const task = db().tasks.find((t) => t.id === params.task_id);
    if (!task) return problem(404, "not_found", "Not found");
    if (task.state !== "failed" && task.state !== "cancelled")
      return problem(409, "not_retryable", "Can't retry", "Only failed or cancelled tasks run again.");
    task.state = "queued";
    task.attempts = 0;
    task.run_after = now();
    delete task.last_error;
    delete task.finished_at;
    taskEvent("task.queued", task);
    commit();
    return json(task);
  }),

  op("get", "/queue", () => {
    const admin = requireAdmin();
    return admin instanceof Response ? admin : json(queueState(db()));
  }),

  op("patch", "/queue/kinds/{kind}", async ({ params, request }) => {
    const admin = requireAdmin();
    if (admin instanceof Response) return admin;
    const { paused } = (await request.json()) as S["UpdateQueueKindRequest"];
    const d = db();
    const kind = String(params.kind);
    d.pausedKinds = paused ? [...new Set([...d.pausedKinds, kind])] : d.pausedKinds.filter((k) => k !== kind);
    commit();
    return json(queueState(d));
  }),

  ...libraryViewOperations(requireUser),
  ...updateRunOperations(requireUser, requireAdmin, db, commit),
  ...oidcOperations(requireUser, requireAdmin, db, commit),
  ...importOperations(requireUser, {
    addToLibrary: (user, entryId) => {
      const added = addToLibrary(user, entryId);
      return added ? { created: added.created, workId: added.entry.work.id } : undefined;
    },
  }),
];

// Jobs: the same model for the server's, meta's and plugins' (contracts/jobs.md).

function listJobs(store: JobStore): Response {
  return json<S["JobList"]>({ jobs: store.jobs });
}

function getJob(store: JobStore, jobId: string): Response {
  const job = store.jobs.find((j) => j.id === jobId);
  return job ? json(job) : problem(404, "not_found", "Not found", `No job "${jobId}".`);
}

function listRuns(store: JobStore, jobId: string, request: Request): Response {
  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const runs = store.runs
    .filter((r) => r.summary.job_id === jobId && (!status || r.summary.status === status))
    .map((r) => r.summary);
  const { items, next } = paginate(runs, url);
  return json<S["JobRunList"]>({ runs: items, next_page_token: next });
}

/** Starts a run; a running job answers 409 naming its run (plugins in `current_run`, with their own IDs). */
async function runJob(
  store: JobStore,
  jobId: string,
  request: Request,
  by: string | undefined,
  runField: "current_run_id" | "current_run",
): Promise<Response> {
  const job = store.jobs.find((j) => j.id === jobId);
  if (!job) return problem(404, "not_found", "Not found");
  if (job.disabled_reason) {
    return problem(409, "job_disabled", "Job disabled", `${job.id} is disabled: ${job.disabled_reason}`);
  }
  // meta's duplicates jobs never run together: the other one's run is named.
  const together = ["duplicates", "merge_duplicates"];
  const busy = together.includes(job.id) ? store.jobs.find((j) => together.includes(j.id) && j.running) : undefined;
  const current = job.running ? job.current_run_id : busy?.current_run_id;
  if (job.running || busy) {
    return HttpResponse.json(
      {
        type: "about:blank",
        title: "Already running",
        status: 409,
        code: "already_running",
        detail: `the job is running as ${current}`,
        ...(current ? { [runField]: current } : {}),
      },
      { status: 409, headers: { "Content-Type": "application/problem+json" } },
    );
  }
  const text = await request.text();
  const given = (text ? (JSON.parse(text) as S["RunJobRequest"]).params : undefined) ?? {};
  const unknown = Object.keys(given).filter((name) => !job.params.some((p) => p.name === name));
  const missing = job.params.filter((p) => p.required && !given[p.name] && !p.default).map((p) => p.name);
  if (unknown.length || missing.length) {
    return problem(
      400,
      "invalid_request",
      "Invalid parameters",
      [...unknown.map((n) => `unknown parameter ${n}`), ...missing.map((n) => `${n} is required`)].join("; "),
    );
  }
  const started = startRun(store, job, given, "manual", by);
  commit();
  return json(started.summary, 202);
}

function getRun(store: JobStore, runId: string): Response {
  const found = store.runs.find((r) => r.summary.id === runId);
  return found ? json(found) : problem(404, "not_found", "Not found");
}

function cancelRun(store: JobStore, runId: string, by: string | undefined): Response {
  const found = store.runs.find((r) => r.summary.id === runId);
  if (!found) return problem(404, "not_found", "Not found");
  if (found.summary.status !== "running") return problem(409, "not_running", "Not running", "The run has finished.");
  const job = store.jobs.find((j) => j.id === found.summary.job_id);
  if (!job?.cancellable) return problem(409, "not_cancellable", "Can't cancel", "This job can't stop midway.");
  finishRun(store, found, "cancelled", `Cancelled by ${by ?? "an admin"}`);
  commit();
  return json(found.summary, 202);
}

/** meta's jobs, through the server: for admins, while meta is connected. */
function metaJobStore(): JobStore | Response {
  const admin = requireAdmin();
  if (admin instanceof Response) return admin;
  if (!db().meta.check.configured) {
    return problem(503, "meta_unavailable", "The metadata service isn't connected", "Connect it first.");
  }
  const store = db().metaJobs;
  // As meta does, per request: with the database searching directly, there's no index to work on.
  const postgres = db().searchEngine.settings.backend === "postgres";
  for (const job of store.jobs.filter((j) => j.id === "search-rebuild" || j.id === "search-indexer")) {
    if (postgres) job.disabled_reason = SEARCH_ENGINE_ONLY;
    else delete job.disabled_reason;
  }
  return store;
}

const SEARCH_ENGINE_ONLY =
  "Only with a search engine (Typesense or Meilisearch): PostgreSQL searches the database directly and needs no index.";

/** A plugin's jobs: for admins, on a plugin with the jobs capability that is turned on. */
function pluginJobStore(pluginId: string): JobStore | Response {
  const admin = requireAdmin();
  if (admin instanceof Response) return admin;
  const plugin = db().plugins.find((p) => p.id === pluginId);
  if (!plugin) return problem(404, "not_found", "Not found", "No such plugin.");
  if (!plugin.capabilities.includes("jobs")) {
    return problem(422, "no_jobs", "No jobs", "This plugin has no jobs.");
  }
  if (!plugin.enabled) return problem(409, "plugin_disabled", "Plugin turned off", "Turn the plugin on first.");
  const jobs = db().pluginJobs;
  jobs[pluginId] ??= { jobs: [], runs: [], quiet: true };
  return jobs[pluginId];
}

/** A plugin with the packages capability, turned on; or the problem. */
function packagesPlugin(pluginId: string): S["Plugin"] | Response {
  const plugin = db().plugins.find((p) => p.id === pluginId);
  if (!plugin) return problem(404, "not_found", "Not found", "No such plugin.");
  if (!plugin.capabilities.includes("packages")) {
    return problem(422, "no_packages", "No packages", "This plugin doesn't manage packages.");
  }
  if (!plugin.enabled) return problem(409, "plugin_disabled", "Plugin turned off", "Turn the plugin on first.");
  return plugin;
}

/** One of such a plugin's packages; or the problem. */
function pluginPackage(pluginId: string, packageId: string): { plugin: S["Plugin"]; pkg: MockPackage } | Response {
  const plugin = packagesPlugin(pluginId);
  if (plugin instanceof Response) return plugin;
  const pkg = db().packages[pluginId]?.find((p) => p.id === packageId);
  return pkg ? { plugin, pkg } : problem(404, "not_found", "Not found", "No such package.");
}

/**
 * A profile's proxy and solver must exist, and be shared or in its own scope (a plugin's own
 * serve it, its extensions and its sources; a provider's, that provider); a fixed user agent
 * needs a value.
 */
function checkProfile(body: S["NetworkProfileSettings"], owner?: S["NetworkProfile"]["owner"]): Response | undefined {
  const d = db();
  const scope = (o: S["NetworkProfile"]["owner"]) =>
    !o ? "" : o.kind === "provider" ? `provider:${o.id}` : `plugin:${o.kind === "plugin" ? o.id : o.id.split(":")[0]}`;
  const fits = (item: { owner?: S["NetworkProfile"]["owner"] }) => !item.owner || scope(item.owner) === scope(owner);
  const proxy = d.proxies.find((p) => p.id === body.proxy_id);
  if (body.proxy_id && (!proxy || !fits(proxy))) {
    return problem(400, "invalid_request", "Unknown proxy", "proxy_id: no such proxy here.");
  }
  const solver = d.solvers.find((s) => s.id === body.solver_id);
  if (body.solver_id && (!solver || !fits(solver))) {
    return problem(400, "invalid_request", "Unknown solver", "solver_id: no such solver here.");
  }
  if (body.user_agent?.mode === "fixed" && !body.user_agent.value) {
    return problem(400, "invalid_request", "No user agent", "user_agent: a fixed user agent needs a value.");
  }
  return undefined;
}

/** The server checks a plugin seconds after its settings are saved; the mock, sooner. */
const PLUGIN_RECHECK_MS = 300;

/** A check of a plugin, as the server makes after a sync or a settings save. */
function checkPlugin(plugin: S["Plugin"]): void {
  plugin.checked_at = now();
  // Like a plugin that adds stores in the background: one it can't reach shows in its health.
  const stores = (db().pluginConfigs[plugin.id]?.values.stores ?? []) as { url?: string }[];
  const failing = stores.find((store) => store.url?.includes("unreachable"));
  if (failing) {
    plugin.health = "degraded";
    plugin.health_message = `adding store ${failing.url}: can't be reached`;
  } else if (plugin.health === "degraded") {
    plugin.health = "ok";
    delete plugin.health_message;
  }
  commit();
  emit("plugin.health", {
    plugin_id: plugin.id,
    health: plugin.health,
    ...(plugin.health_message ? { health_message: plugin.health_message } : {}),
  });
}

export const handlers = operations.map((operation) => operation.handler);

type MockEventMap = { message: string; ready: string } & { [K in EventType]: string };

/** The event stream, for the browser (tests use a fake EventSource fed by the same events). */
export function createEventsHandler() {
  // Refused without a session; anyone else falls through to the stream.
  const refused = http.get(mockUrl("/events"), () => {
    const user = requireUser();
    return user instanceof Response ? user : undefined;
  });
  const stream = sse<MockEventMap>(mockUrl("/events"), ({ client, request }) => {
    client.send({ event: "ready", data: "{}" });
    const off = onMockEvent((type, data) => {
      if (request.signal.aborted) {
        off();
        return;
      }
      try {
        client.send({ event: type as EventType, data: JSON.stringify(data) });
      } catch {
        off(); // the page went away without closing the stream
      }
    });
    const offEnd = onStreamsEnd(() => {
      off();
      offEnd();
      client.close();
    });
    request.signal.addEventListener("abort", () => {
      off();
      offEnd();
    });
  });
  return [refused, stream];
}
