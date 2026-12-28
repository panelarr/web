// SPDX-License-Identifier: GPL-3.0-or-later

// Imports from another app's backup, as the server keeps them: per user, matched in the
// background a few series at a time with `import.progress` and then `import.finished`, then
// applied the same way. The mock can't read a backup: any gzip file is "a backup" holding the
// same made-up library.
import { HttpResponse } from "msw";
import type { components } from "@/api/schema.gen";
import { CATALOG, withinCeiling } from "./catalog";
import { commit, db, type MockDb, newId } from "./db";
import { emit } from "./events";
import { type MockOperation, op, problem } from "./op";

type S = components["schemas"];

/** An import and whose it is, with every series' final outcome (shown once the preview reaches it). */
export interface MockImport {
  user_id: string;
  sha256: string;
  import: S["Import"];
  items: S["ImportItem"][];
  /** Whether its preview finished: only then can it be applied (or resumed). */
  previewed: boolean;
  /** Series apply has gone through, in the backup's order: a resumed apply goes on from here. */
  applied: number;
  /** While asking sources again: the series still to ask. */
  asking?: number[];
}

/** What the mock needs from the rest of the mock server (set by `importOperations`). */
export interface ImportDeps {
  addToLibrary: (user: S["User"], entryId: string) => { created: boolean; workId: string } | undefined;
}
let deps: ImportDeps | undefined;

export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
/** The most titles a list holds, and the highest chapter the mock knows of any work. */
const MAX_LIST_ITEMS = 5000;
const HIGHEST_CHAPTER = 40;
/** The most imports a user keeps, as the server's cap. */
export const MAX_IMPORTS = 20;
/** Series the mock's preview matches per tick (a tick is a second in the browser). */
const PER_TICK = 12;
/** Series the mock's apply goes through per tick: slower, so there's time to cancel. */
const APPLY_PER_TICK = 5;
/** Last-read times in the future the mock's apply caps, once. */
const CLAMPED = 2;

/** The server's messages for a series whose source didn't answer: in the preview, and applying. */
export const WHY_NO_ANSWER =
  "the source didn't answer for this series, so only the backup's title was looked up: choose the work, or match again later";
export const WHY_UNAVAILABLE = "the source didn't answer, so the series isn't attached; chapters are placed by number";

/** Sources misbehaving: set by tests, and by the `silent-source` scenario. */
export interface ImportFaults {
  /** Series of an uploaded backup that need a choice because their source didn't answer. */
  unanswered: number[];
  /** Series whose source doesn't answer while applying: imported without it. */
  silent: number[];
  /** Of those, the ones that don't answer the next "Ask the sources again" either. */
  stillSilent: number[];
  /** How many calls that need a source are refused as `source_busy` from now on. */
  busy: number;
}

/** The server's messages for a series apply kept something for. */
export const WHY_MAY_NOT_ATTACH =
  "reading imported; the series isn't attached: your account may not add works or fix matches, so chapters are placed by number";
const WHY_KEPT_OTHER = "kept the series already attached on this source; chapters are placed by number";

const TITLES = [
  "Harbor Lights",
  "Pocket Knight",
  "The Cartographer's Daughter",
  "Snowfall Arcade",
  "Brass Lungs",
  "Kitchen Witch Diaries",
  "Seventh Lighthouse",
  "Moth and Lantern",
  "Paper Moon Cafe",
  "Thunderhead Valley",
  "Velvet Tide",
  "Ash Garden",
  "The Tin Astronomer",
  "Fox Lane Apartments",
  "Hollow Bell",
  "Saltwind Couriers",
];
const PEOPLE = ["Mina Kurosawa", "Ito Hanabusa", "Yuna Seo", "Lin Qiao", "Rafael Ortega"];
/** Made-up sources, as named in the backup (no language). */
const SOURCES = [
  { compat: "mihon:1001", name: "Example Source", id: "example:1001" },
  { compat: "mihon:1002", name: "Sample Scans", id: "example:1002" },
];
const MISSING_SOURCE = { compat: "mihon:3101", name: "Lantern Reader" };
const OTHER_MISSING = { compat: "mihon:9001", name: "Old Mirror" };
const CATEGORIES: S["ImportCategory"][] = [
  { name: "Reading", series: 22 },
  { name: "Plan to read", series: 11 },
  { name: "Favourites", series: 4 },
];

/** How many series of the made-up backup end up with each outcome, in its order. */
const PLAN: ReadonlyArray<[S["ImportOutcome"], number]> = [
  ["ready", 30],
  ["in_library", 3],
  ["needs_choice", 2],
  ["not_found", 2],
  ["source_missing", 4],
  ["not_allowed", 1],
];

function title(i: number): string {
  const base = TITLES[i % TITLES.length] as string;
  const round = Math.floor(i / TITLES.length);
  return round === 0 ? base : `${base} ${round + 1}`;
}

/** The made-up backup's series. Fixed dates and numbers only, so nothing depends on today. */
export function backupItems(): S["ImportItem"][] {
  const outcomes = PLAN.flatMap(([outcome, n]) => Array.from({ length: n }, () => outcome));
  return outcomes.map((outcome, idx) => {
    const missing = outcome === "source_missing" || outcome === "not_found";
    const known = SOURCES[idx % SOURCES.length] as (typeof SOURCES)[number];
    const source = missing ? (idx % 4 === 3 ? OTHER_MISSING : MISSING_SOURCE) : known;
    const chaptersRead = (idx * 7) % 40;
    const bookmarks = idx % 5 === 0 ? 2 : 0;
    const item: S["ImportItem"] = {
      idx,
      title: title(idx),
      author: PEOPLE[idx % PEOPLE.length] as string,
      artist: PEOPLE[(idx + 2) % PEOPLE.length] as string,
      source_name: source.name,
      source_compat_id: source.compat,
      series_key: `/series/${4000 + idx}`,
      added_at: `2025-0${(idx % 9) + 1}-1${idx % 10}T08:00:00Z`,
      categories: [(CATEGORIES[idx % CATEGORIES.length] as S["ImportCategory"]).name],
      outcome,
      candidates: [],
      chapters: chaptersRead + bookmarks + (idx % 3 === 0 ? 1 : 0),
      chapters_read: chaptersRead,
      bookmarks,
      placed: 0,
      unplaced: 0,
      pending: 0,
    };
    if (outcome === "ready" || outcome === "in_library") {
      item.entry_id = `ent_${1000 + (idx % 24)}`;
      item.source_id = known.id;
    }
    if (outcome === "source_missing") item.entry_id = `ent_${1000 + (idx % 24)}`;
    if (outcome === "in_library") item.work_id = `0f3c5d2e-7a10-4b6c-9d1e-${String(100000000000 + idx)}`;
    if (outcome === "needs_choice") {
      item.candidates = [
        { entry_id: "ent_1003", title: "Paper Kites Over Harbor Town", year: 2015, score: 0.82, authors_match: false },
        { entry_id: "ent_1014", title: "Glass Sea", year: 2012, score: 0.64, matched_title: "Glass Sea" },
      ];
    }
    if (outcome === "not_allowed") item.message = "This work is above your content rating limit.";
    return item;
  });
}

function summaryOf(items: S["ImportItem"][]): S["ImportSummary"] {
  const sum = (pick: (item: S["ImportItem"]) => number) => items.reduce((n, item) => n + pick(item), 0);
  return {
    series: items.length,
    out_of_library: 0,
    chapters: sum((item) => item.chapters_read + 12),
    chapters_read: sum((item) => item.chapters_read),
    in_progress: sum((item) => (item.idx % 3 === 0 ? 1 : 0)),
    bookmarks: sum((item) => item.bookmarks),
    history: sum((item) => Math.min(item.chapters_read, 10)),
    tracker_links: 5,
    categories: structuredClone(CATEGORIES),
    package_hints: [],
  };
}

/** Packages that would provide missing sources: known once the preview is done. */
function packageHints(items: S["ImportItem"][]): S["ImportPackageHint"][] {
  const series = items.filter(
    (item) =>
      item.source_compat_id === MISSING_SOURCE.compat &&
      (item.outcome === "source_missing" || item.outcome === "not_found"),
  ).length;
  return series > 0
    ? [{ plugin_id: "stores", package_id: "org.example.lantern", package_name: "Lantern Reader", series }]
    : [];
}

/** The series the preview has reached show their outcome; the rest are pending. */
function visibleItem(found: MockImport, item: S["ImportItem"]): S["ImportItem"] {
  if (found.previewed || item.idx < found.import.progress.done) return item;
  const {
    entry_id: _e,
    work_id: _w,
    source_id: _s,
    message: _m,
    result: _r,
    highest_chapter: _h,
    source_unanswered: _u,
    ...rest
  } = item;
  return { ...rest, outcome: "pending", candidates: [] };
}

export const OVER_LIMIT = "the work is above the content limit of this instance";

function outcomesOf(found: MockImport): S["ImportOutcomeCount"][] {
  const counts = new Map<S["ImportOutcome"], S["ImportOutcomeCount"]>();
  for (const raw of found.items) {
    const item = visibleItem(found, raw);
    const count = counts.get(item.outcome) ?? {
      outcome: item.outcome,
      series: 0,
      skipped: 0,
      chapters_read: 0,
      bookmarks: 0,
    };
    count.series += 1;
    if (item.result === "skipped") count.skipped = (count.skipped ?? 0) + 1;
    // As the server: the refusals by the content limit are counted by their message.
    if (item.outcome === "not_allowed" && item.message === OVER_LIMIT) {
      count.above_instance_limit = (count.above_instance_limit ?? 0) + 1;
    }
    count.chapters_read += item.chapters_read;
    count.bookmarks += item.bookmarks;
    counts.set(item.outcome, count);
  }
  return [...counts.values()];
}

function resultsOf(found: MockImport): S["ImportResultCount"][] {
  const counts = new Map<S["ImportResult"], number>();
  for (const item of found.items) if (item.result) counts.set(item.result, (counts.get(item.result) ?? 0) + 1);
  return [...counts].map(([result, series]) => ({ result, series }));
}

/** Whether an applied title of a list still has reading without a chapter. */
function waits(item: S["ImportItem"]): boolean {
  const through = item.list?.read_through;
  return !!item.result && item.result !== "skipped" && (item.pending > 0 || (through ?? 0) > HIGHEST_CHAPTER);
}

function waitingOf(found: MockImport): S["ImportWaiting"] | undefined {
  const items = found.items.filter(waits);
  if (items.length === 0) return undefined;
  return {
    series: items.length,
    chapters: items.reduce((n, item) => n + item.pending, 0),
    read_through: items.filter((item) => (item.list?.read_through ?? 0) > HIGHEST_CHAPTER).length,
    works_gone: 0,
  };
}

/** Changes with every skip, chosen entry, new match and apply result, as the server's does. */
function revisionOf(found: MockImport): string {
  const text = JSON.stringify(found.items.map((item) => [item.outcome, item.entry_id, item.result]));
  let hash = found.items.length;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

const unanswered = (item: S["ImportItem"]) =>
  !!item.source_unanswered && item.outcome === "needs_choice" && !item.result;

function view(found: MockImport): S["Import"] {
  const waiting = waitingOf(found);
  return {
    ...found.import,
    revision: revisionOf(found),
    outcomes: outcomesOf(found),
    results: resultsOf(found),
    without_source: found.items.filter((item) => item.without_source).length,
    source_unanswered: found.items.filter(unanswered).length,
    ...(waiting ? { waiting } : {}),
  };
}

export function importsOf(d: MockDb, userId: string): MockImport[] {
  d.imports ??= [];
  return d.imports.filter((i) => i.user_id === userId);
}

const RUNNING: S["ImportState"][] = ["previewing", "applying"];
/** A long list moves on in bigger steps, so a tick count stays small. */
const perTick = (total: number, base: number) => Math.max(base, Math.ceil(total / 10));

/** Moves every preview and apply on by a few series, with events as the server sends them. */
export function tickImports(d: MockDb): boolean {
  let changed = false;
  for (const found of d.imports ?? []) {
    const imp = found.import;
    if (imp.state === "previewing") {
      imp.progress = {
        ...imp.progress,
        done: Math.min(imp.progress.total, imp.progress.done + perTick(imp.progress.total, PER_TICK)),
      };
      changed = true;
      emit("import.progress", { import_id: imp.id, done: imp.progress.done, total: imp.progress.total });
      if (imp.progress.done >= imp.progress.total) {
        found.previewed = true;
        imp.state = "preview";
        imp.finished_at = new Date().toISOString();
        imp.summary = { ...imp.summary, package_hints: packageHints(found.items) };
        emit("import.finished", { import_id: imp.id, state: imp.state });
      }
    } else if (imp.state === "applying" && found.asking) {
      const now = found.asking.splice(0, APPLY_PER_TICK);
      for (const idx of now) askAgain(d, found, idx);
      const total = found.items.filter((item) => item.applied_at).length;
      imp.progress = { done: total - found.asking.length, total };
      changed = true;
      emit("import.progress", { import_id: imp.id, done: imp.progress.done, total });
      if (found.asking.length === 0) {
        delete found.asking;
        imp.state = "done";
        imp.finished_at = new Date().toISOString();
        emit("import.finished", { import_id: imp.id, state: imp.state });
      }
    } else if (imp.state === "applying") {
      const user = d.users.find((u) => u.id === found.user_id);
      const end = Math.min(found.items.length, found.applied + perTick(found.items.length, APPLY_PER_TICK));
      for (; found.applied < end; found.applied++) {
        const item = found.items[found.applied];
        if (user && item) applyItem(d, found, user, item);
      }
      imp.progress = { done: found.applied, total: found.items.length };
      changed = true;
      emit("import.progress", { import_id: imp.id, done: imp.progress.done, total: imp.progress.total });
      if (found.applied >= found.items.length) {
        imp.state = "done";
        imp.finished_at = new Date().toISOString();
        emit("import.finished", { import_id: imp.id, state: imp.state });
      }
    }
  }
  return changed;
}

/** Asks a series' source again, as the server does: it is attached, or stays for another try. */
function askAgain(d: MockDb, found: MockImport, idx: number): void {
  const item = found.items[idx];
  if (!item?.without_source) return;
  const faults = d.importFaults;
  if (faults?.stillSilent.includes(idx)) {
    faults.stillSilent = faults.stillSilent.filter((i) => i !== idx);
    return;
  }
  delete item.without_source;
  delete item.message;
  item.source_id = SOURCES.find((s) => s.compat === item.source_compat_id)?.id;
}

/** The user's series some import of theirs applied already (by source and series key). */
function importedKey(userId: string, item: S["ImportItem"]): string {
  return `${userId}|${item.source_compat_id}|${item.series_key || item.title}`;
}

/**
 * Applies one series as the server does: series with a work go into the library (a new entry
 * keeps the backup's added date) and get their reading; a series applied before by any of the
 * user's imports is `already_imported`. Series that need a choice, weren't found or aren't
 * allowed are left as they are.
 */
function applyItem(d: MockDb, found: MockImport, user: S["User"], item: S["ImportItem"]): void {
  if (item.result) return;
  if (!item.entry_id || !["ready", "in_library", "source_missing"].includes(item.outcome)) return;
  d.importedSeries ??= [];
  const key = importedKey(user.id, item);
  const added = deps?.addToLibrary(user, item.entry_id);
  if (added?.created && item.added_at) {
    const entry = d.library.find((e) => e.user_id === user.id && e.work_id === added.workId);
    if (entry) entry.added_at = item.added_at;
  }
  if (added) item.work_id = added.workId;
  item.applied_at = new Date().toISOString();
  if (d.importedSeries.includes(key)) {
    item.result = "already_imported";
    return;
  }
  d.importedSeries.push(key);
  item.result = "applied";
  item.added = added?.created ?? false;
  if (item.list) {
    const through = item.list.read_through;
    item.placed = Math.min(through ?? item.chapters_read, HIGHEST_CHAPTER);
    if ((through ?? 0) > HIGHEST_CHAPTER) {
      item.message = `read up to ${through}, but the highest chapter Panelarr knows is ${HIGHEST_CHAPTER}: check the number; chapters up to it are marked read when they appear`;
    }
    if (!found.import.summary.dropped_dates) found.import.summary = { ...found.import.summary, dropped_dates: 2 };
    return;
  }
  // A newly attached series' chapters come after its first check; some marks name no chapter.
  item.pending = item.outcome === "ready" && item.idx % 6 === 1 ? 2 : 0;
  item.unplaced = item.idx % 10 === 7 ? 1 : 0;
  item.placed = Math.max(0, item.chapters - item.pending - item.unplaced);
  const mayAttach = user.role === "admin" || user.grants.may_add || user.grants.may_manage_matches;
  const silent = d.importFaults?.silent.includes(item.idx) && !!item.source_id;
  if (silent) {
    item.without_source = true;
    delete item.source_id;
  }
  const messages = [
    silent ? WHY_UNAVAILABLE : "",
    item.source_id && !mayAttach ? WHY_MAY_NOT_ATTACH : "",
    item.outcome === "ready" && item.idx === 4 ? WHY_KEPT_OTHER : "",
    item.unplaced > 0 ? `${item.unplaced} chapters couldn't be placed: Panelarr has no such chapters` : "",
  ].filter(Boolean);
  if (messages.length > 0) item.message = messages.join("; ");
  if (!found.import.summary.clamped_times) found.import.summary = { ...found.import.summary, clamped_times: CLAMPED };
}

/** A finished preview of the made-up backup for `userId`, for tests and seeded states. */
export function seedImport(d: MockDb, userId: string, createdAt = "2026-11-01T10:00:00Z"): S["Import"] {
  const items = backupItems();
  const found: MockImport = {
    user_id: userId,
    sha256: newId(),
    items,
    previewed: true,
    applied: 0,
    import: {
      id: newId(),
      format: "mihon_backup",
      origin: "file",
      state: "preview",
      created_at: createdAt,
      finished_at: createdAt,
      progress: { done: items.length, total: items.length },
      summary: { ...summaryOf(items), package_hints: packageHints(items) },
      outcomes: [],
      results: [],
    },
  };
  d.imports ??= [];
  d.imports.unshift(found);
  commit();
  return view(found);
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What the server does with an uploaded file's bytes. Component tests call it directly:
 * jsdom's files lose their bytes on the way through Node's fetch.
 */
export async function receiveBackup(user: S["User"], bytes: Uint8Array): Promise<Response> {
  if (bytes.length > MAX_BACKUP_BYTES) {
    return problem(413, "too_large", "Too large", "A backup can be at most 64 MiB.");
  }
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return problem(422, "bad_backup", "Not a backup", "The file isn't gzip: is it a .tachibk backup?");
  }
  const d = db();
  const sha = await sha256(bytes);
  const mineAll = importsOf(d, user.id);
  const same = mineAll.find((i) => i.sha256 === sha && i.import.state !== "failed" && i.import.state !== "cancelled");
  if (same) return HttpResponse.json(view(same), { status: 200 });
  const refused = roomFor(mineAll);
  if (refused) return refused;
  const items = backupItems();
  for (const idx of d.importFaults?.unanswered ?? []) {
    const item = items[idx];
    if (item?.outcome === "needs_choice") Object.assign(item, { message: WHY_NO_ANSWER, source_unanswered: true });
  }
  const found: MockImport = {
    user_id: user.id,
    sha256: sha,
    items,
    previewed: false,
    applied: 0,
    import: {
      id: newId(),
      format: "mihon_backup",
      origin: "file",
      state: "previewing",
      created_at: new Date().toISOString(),
      progress: { done: 0, total: items.length },
      summary: summaryOf(items),
      outcomes: [],
      results: [],
    },
  };
  d.imports.unshift(found);
  commit();
  return HttpResponse.json(view(found), { status: 202 });
}

/** The 400 the server answers for an entry the user may not see. */
function noSuchEntry(): Response {
  return HttpResponse.json(
    {
      type: "about:blank",
      title: "Invalid request",
      status: 400,
      code: "invalid_request",
      detail: "entry_id: no such catalogue entry",
      errors: [{ field: "entry_id", message: "no such catalogue entry" }],
    },
    { status: 400, headers: { "Content-Type": "application/problem+json" } },
  );
}

const BUSY = "the source is busy; try again shortly";

/** Only a choice made after apply reads the series at its source, so only that can find it busy. */
function sourceIsBusy(found: MockImport, choices: ReadonlyArray<{ entry_id?: string }>): boolean {
  const faults = db().importFaults;
  const reads = found.import.state === "done" && choices.some((choice) => choice.entry_id);
  if (!faults || faults.busy <= 0 || !reads) return false;
  faults.busy--;
  return true;
}

/**
 * Sets the work of a series by hand, or skips it, as the server does: the choice waits for
 * apply, or is applied at once when the import was applied already.
 */
function resolveItem(found: MockImport, user: S["User"], idx: number, body: S["ImportResolve"]): Response {
  const imp = found.import;
  if (RUNNING.includes(imp.state)) {
    return problem(
      409,
      "import_running",
      "An import is running",
      "an import of yours is running: wait for it, cancel it or delete it",
    );
  }
  const item = found.items[idx];
  if (!item) return problem(404, "not_found", "Not found", "no such series in the import");
  if (!found.previewed && (!body.skip || item.idx >= imp.progress.done)) {
    if (imp.format !== "list") return problem(404, "not_found", "Not found", "no such series in the import");
    return problem(409, "import_preview_unfinished", "Not matched yet", "the series aren't all matched yet");
  }
  const itemState = () =>
    problem(409, "import_item_state", "Not in that state", "the series can't be resolved that way in its state");
  if (body.skip) {
    if (item.result) return itemState();
    item.result = "skipped";
    commit();
    return HttpResponse.json(item);
  }
  // A series that goes to a work without a metadata entry takes one in one step.
  const bare = !item.result && !!item.work_id && !item.entry_id;
  if (!(bare || item.result === "skipped" || (!item.result && ["needs_choice", "not_found"].includes(item.outcome)))) {
    return itemState();
  }
  const entry = CATALOG.find((e) => e.id === body.entry_id);
  if (!entry || !withinCeiling(entry.content_rating, user.grants.content_rating_ceiling)) return noSuchEntry();
  const d = db();
  const work = d.works.find((w) => w.entry_id === entry.id);
  const inLibrary = !!work && d.library.some((e) => e.user_id === user.id && e.work_id === work.id);
  const source = SOURCES.find((s) => s.compat === item.source_compat_id);
  const list = imp.format === "list";
  if (!inLibrary && user.role !== "admin" && !user.grants.may_add) {
    return problem(422, "not_allowed", "Not allowed", "your account may not add works");
  }
  delete item.result;
  item.entry_id = entry.id;
  if (work) item.work_id = work.id;
  item.outcome = inLibrary ? "in_library" : source || list ? "ready" : "source_missing";
  if (list) item.highest_chapter = HIGHEST_CHAPTER;
  if (source) item.source_id = source.id;
  if (imp.state !== "preview") applyItem(d, found, user, item);
  commit();
  return HttpResponse.json(item);
}

/** A title of a list as the preview leaves it: the outcome goes round by its position. */
function listItem(given: S["ImportListItem"], idx: number): S["ImportItem"] {
  const { ref, title, chapters, categories, added_at, ...details } = given;
  const outcome =
    idx % 10 === 2 ? "not_found" : idx % 5 === 1 ? "needs_choice" : idx % 12 === 3 ? "in_library" : "ready";
  const item: S["ImportItem"] = {
    idx,
    ref,
    title,
    list: details,
    source_name: "",
    author: "",
    artist: "",
    source_compat_id: "",
    series_key: "",
    categories: categories ?? [],
    outcome,
    candidates: [],
    chapters: chapters?.length ?? 0,
    chapters_read: chapters?.filter((c) => c.read).length ?? 0,
    bookmarks: chapters?.filter((c) => c.bookmark).length ?? 0,
    placed: 0,
    unplaced: 0,
    pending: 0,
  };
  if (added_at) item.added_at = added_at;
  if (outcome === "ready" || outcome === "in_library") {
    item.entry_id = `ent_${1000 + (idx % 24)}`;
    item.highest_chapter = HIGHEST_CHAPTER;
  }
  if (outcome === "needs_choice") {
    item.message = "two works have this title: choose one";
    item.candidates = [
      {
        entry_id: "ent_1003",
        title: "Paper Kites Over Harbor Town",
        authors: ["Yuna Seo"],
        year: 2015,
        type: "manga",
        score: 0.82,
      },
      { entry_id: "ent_1014", title: "Glass Sea", year: 2012, type: "manhwa", score: 0.64, in_library: true },
    ];
  }
  if (outcome === "not_found") item.message = "nothing in the catalogue has this title";
  return item;
}

function listSummary(items: S["ImportItem"][]): S["ImportSummary"] {
  const unused = items.filter((item) => item.categories.length > 0).length;
  return {
    ...summaryOf(items),
    chapters: items.reduce((n, item) => n + item.chapters, 0),
    in_progress: 0,
    history: 0,
    tracker_links: 0,
    categories: [],
    read_through: items.filter((item) => item.list?.read_through !== undefined).length,
    ...(unused > 0 ? { not_used_yet: [{ field: "categories", series: unused }] } : {}),
  };
}

function newList(
  d: MockDb,
  userId: string,
  given: S["ImportListItem"][],
  more: Partial<S["Import"]> & Pick<S["Import"], "state" | "origin">,
  sha = newId(),
): MockImport {
  const items = given.map(listItem);
  const found: MockImport = {
    user_id: userId,
    sha256: sha,
    items,
    previewed: false,
    applied: 0,
    import: {
      id: newId(),
      format: "list",
      created_at: new Date().toISOString(),
      progress: { done: 0, total: items.length },
      summary: listSummary(items),
      outcomes: [],
      results: [],
      ...more,
    },
  };
  d.imports ??= [];
  d.imports.unshift(found);
  commit();
  return found;
}

/** A made-up title of a list, with the hints an assistant might give. */
export function listTitle(i: number): S["ImportListItem"] {
  return {
    ref: String(i + 1),
    title: title(i),
    authors: [PEOPLE[i % PEOPLE.length] as string],
    year: 2005 + (i % 20),
    type: i % 3 === 0 ? "manhwa" : "manga",
    external_ids: [{ provider: "anilist", id: String(9000 + i) }],
    read_through: i % 7 === 0 ? 45 : 1 + (i % 30),
    ...(i % 4 === 0 ? { alt_titles: [`${title(i)} (alternative)`], last_read_at: "2025-03-04T10:00:00Z" } : {}),
  };
}

/** A list of `count` made-up titles for `userId`: still a draft, or with its preview done. */
export function seedList(
  d: MockDb,
  userId: string,
  { count = 12, draft = false, name = "My old list", createdAt = "2026-11-01T10:00:00Z" } = {},
): S["Import"] {
  const given = Array.from({ length: count }, (_, i) => listTitle(i));
  const found = newList(d, userId, given, {
    name,
    origin: "assistant",
    state: draft ? "draft" : "preview",
    created_at: createdAt,
  });
  if (!draft) {
    found.previewed = true;
    found.import.progress = { done: count, total: count };
    found.import.finished_at = createdAt;
    commit();
  }
  return view(found);
}

/** The server's checks of an uploaded list, as far as the mock needs them. */
export async function receiveList(user: S["User"], text: string): Promise<Response> {
  const bad = (errors: Array<{ field: string; message: string }>) =>
    HttpResponse.json(
      {
        type: "about:blank",
        title: "Invalid list",
        status: 422,
        code: "bad_list",
        detail: "the file isn't a list Panelarr can take",
        errors,
      },
      { status: 422, headers: { "Content-Type": "application/problem+json" } },
    );
  let parsed: S["ImportListFile"];
  try {
    parsed = JSON.parse(text) as S["ImportListFile"];
  } catch {
    return bad([{ field: "file", message: "not valid JSON" }]);
  }
  if (!Array.isArray(parsed?.items) || parsed.items.length === 0 || parsed.items.length > MAX_LIST_ITEMS) {
    return bad([{ field: "items", message: `from 1 to ${MAX_LIST_ITEMS} items` }]);
  }
  const errors = parsed.items.flatMap((item, i) =>
    (["ref", "title"] as const)
      .filter((key) => !item?.[key])
      .map((key) => ({ field: `items.${i}.${key}`, message: "required" })),
  );
  if (errors.length > 0) return bad(errors.slice(0, 20));
  const d = db();
  const sha = await sha256(new TextEncoder().encode(text));
  const mineAll = importsOf(d, user.id);
  const same = mineAll.find((i) => i.sha256 === sha && i.import.state !== "failed" && i.import.state !== "cancelled");
  if (same) return HttpResponse.json(view(same), { status: 200 });
  const refused = roomFor(mineAll);
  if (refused) return refused;
  const more = { state: "previewing", origin: "file", ...(parsed.name ? { name: parsed.name } : {}) } as const;
  return HttpResponse.json(view(newList(d, user.id, parsed.items, more, sha)), { status: 202 });
}

/** Why another import can't start, if it can't. */
function roomFor(mineAll: MockImport[]): Response | undefined {
  if (mineAll.length >= MAX_IMPORTS) {
    return problem(
      409,
      "too_many_imports",
      "Too many imports",
      `you keep ${MAX_IMPORTS} imports already: delete one first`,
    );
  }
  if (mineAll.some((i) => RUNNING.includes(i.import.state))) {
    return problem(409, "import_running", "An import is running", "Another import of yours is running.");
  }
  return undefined;
}

/** A draft's preview, or the rest of one that stopped, or matching some outcomes again. */
function startMatching(found: MockImport, from: number): Response {
  const imp = found.import;
  imp.state = "previewing";
  found.previewed = false;
  delete imp.finished_at;
  imp.progress = { done: from, total: found.items.length };
  commit();
  return HttpResponse.json(view(found), { status: 202 });
}

export function importOperations(requireUser: () => S["User"] | Response, given: ImportDeps): MockOperation[] {
  deps = given;
  const mine = (id: unknown) => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const found = importsOf(db(), user.id).find((i) => i.import.id === id);
    return found ?? problem(404, "not_found", "Not found", "No such import.");
  };
  return [
    op("get", "/me/imports", ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      const url = new URL(request.url);
      const all = importsOf(db(), user.id)
        .map(view)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      const size = Math.min(Math.max(Number(url.searchParams.get("page_size") ?? 50), 1), 200);
      const offset = Number(url.searchParams.get("page_token") || 0);
      const next = offset + size < all.length ? String(offset + size) : "";
      return HttpResponse.json({
        imports: all.slice(offset, offset + size),
        next_page_token: next,
      } satisfies S["ImportList"]);
    }),
    op("post", "/me/imports", async ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BACKUP_BYTES) {
        return problem(413, "too_large", "Too large", "A backup can be at most 64 MiB.");
      }
      let file: FormDataEntryValue | null = null;
      try {
        file = (await request.formData()).get("file");
      } catch {
        file = null;
      }
      if (file === null || typeof file === "string") {
        return problem(400, "invalid_request", "Invalid request", "file: required");
      }
      return receiveBackup(user, new Uint8Array(await file.arrayBuffer()));
    }),
    op("post", "/me/imports/lists/upload", async ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      let file: FormDataEntryValue | null = null;
      try {
        file = (await request.formData()).get("file");
      } catch {
        file = null;
      }
      if (file === null || typeof file === "string") {
        return problem(400, "invalid_request", "Invalid request", "file: required");
      }
      return receiveList(user, await file.text());
    }),
    op("post", "/me/imports/lists", async ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      const { name } = (await request.json()) as S["StartImportListRequest"];
      const d = db();
      const mineAll = importsOf(d, user.id);
      const open = mineAll.find((i) => i.import.state === "draft");
      if (open?.import.name === name) return HttpResponse.json(view(open));
      if (open) return problem(409, "import_draft_open", "A draft is open", `finish ${open.import.name} first`);
      const refused = roomFor(mineAll);
      if (refused) return refused;
      return HttpResponse.json(view(newList(d, user.id, [], { name, origin: "api", state: "draft" })), { status: 201 });
    }),
    op("post", "/me/imports/{id}/items", async ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      if (found.import.state !== "draft") {
        return problem(409, "import_not_draft", "Not a draft", "items can only be added to a draft");
      }
      const { items } = (await request.json()) as S["AddImportItemsRequest"];
      const results = items.map((given): S["ImportItemAdded"] => {
        const at = found.items.findIndex((item) => item.ref === given.ref);
        const item = listItem(given, at < 0 ? found.items.length : at);
        if (at < 0) found.items.push(item);
        else found.items[at] = item;
        return { ref: given.ref, status: at < 0 ? "accepted" : "replaced" };
      });
      found.import.summary = listSummary(found.items);
      found.import.progress = { done: 0, total: found.items.length };
      commit();
      const count = (status: S["ImportItemAdded"]["status"]) => results.filter((x) => x.status === status).length;
      return HttpResponse.json({
        results,
        accepted: count("accepted"),
        replaced: count("replaced"),
        invalid: 0,
        items: found.items.length,
      } satisfies S["ImportItemsAdded"]);
    }),
    op("post", "/me/imports/{id}/preview", ({ params }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const imp = found.import;
      const unfinished = imp.format === "list" && ["cancelled", "failed"].includes(imp.state) && !found.previewed;
      if (imp.state !== "draft" && !unfinished) {
        return problem(409, "import_state", "Not in that state", "only a draft can be previewed");
      }
      if (found.items.length === 0) return problem(409, "import_empty", "No items", "the draft has no items");
      if (importsOf(db(), found.user_id).some((i) => i !== found && RUNNING.includes(i.import.state))) {
        return problem(409, "import_running", "An import is running", "Another import of yours is running.");
      }
      return startMatching(found, imp.state === "draft" ? 0 : imp.progress.done);
    }),
    op("post", "/me/imports/{id}/rematch", async ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const imp = found.import;
      const body = (await request.json()) as S["ImportRematch"];
      const outcomes: string[] = body.outcomes ?? ["not_found"];
      const backup = imp.format !== "list";
      if (imp.state === "draft" || (backup && outcomes.includes("not_found"))) {
        return problem(409, "import_state", "Not in that state", "only a list can be matched again");
      }
      const open = found.items.filter(
        (item) =>
          !item.result &&
          outcomes.includes(item.outcome) &&
          (!backup || item.outcome !== "needs_choice" || item.source_unanswered),
      );
      if (open.length === 0) {
        return problem(409, "import_nothing_to_match", "Nothing to match", "no item with these outcomes is left");
      }
      // The mock finds what it didn't before, unless its source stays silent for one more try.
      const faults = db().importFaults;
      for (const item of open) {
        if (faults?.stillSilent.includes(item.idx)) {
          faults.stillSilent = faults.stillSilent.filter((i) => i !== item.idx);
          continue;
        }
        item.outcome = "ready";
        item.entry_id = `ent_${1000 + (item.idx % 24)}`;
        item.highest_chapter = HIGHEST_CHAPTER;
        item.candidates = [];
        delete item.message;
        delete item.source_unanswered;
      }
      return startMatching(found, found.items.length - open.length);
    }),
    op("post", "/me/imports/{id}/items/resolve", async ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const user = requireUser();
      if (user instanceof Response) return user;
      if (RUNNING.includes(found.import.state)) {
        return problem(409, "import_running", "An import is running", "an import of yours is running");
      }
      const { choices } = (await request.json()) as S["ResolveImportItemsRequest"];
      const results: S["ImportChoiceResult"][] = [];
      const busy = sourceIsBusy(found, choices);
      for (const { idx, ...choice } of choices) {
        if (busy && choice.entry_id) {
          results.push({ idx, status: "refused", code: "source_busy", message: BUSY });
          continue;
        }
        const response = resolveItem(found, user, idx, choice);
        if (response.ok) {
          results.push({ idx, status: choice.skip ? "skipped" : "resolved" });
        } else {
          const { code, detail } = (await response.json()) as S["Problem"];
          results.push({ idx, status: "refused", code, ...(detail ? { message: detail } : {}) });
        }
      }
      const count = (status: S["ImportChoiceResult"]["status"]) => results.filter((x) => x.status === status).length;
      return HttpResponse.json({
        results,
        resolved: count("resolved"),
        skipped: count("skipped"),
        refused: count("refused"),
      } satisfies S["ImportItemsResolved"]);
    }),
    op("get", "/me/imports/{id}", ({ params }) => {
      const found = mine(params.id);
      return found instanceof Response ? found : HttpResponse.json(view(found));
    }),
    op("delete", "/me/imports/{id}", ({ params }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const d = db();
      const waiting = waitingOf(found);
      d.imports = d.imports.filter((i) => i !== found);
      commit();
      if (waiting) return HttpResponse.json({ waiting } satisfies S["ImportDeleted"]);
      return new HttpResponse(null, { status: 204 });
    }),
    op("get", "/me/imports/{id}/items", ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const url = new URL(request.url);
      const outcome = url.searchParams.get("outcome");
      const result = url.searchParams.get("result");
      const list = found.items
        .map((item) => visibleItem(found, item))
        .filter((item) => !outcome || item.outcome === outcome)
        .filter((item) => !result || item.result === result);
      const size = Math.min(Math.max(Number(url.searchParams.get("page_size") ?? 50), 1), 200);
      // The token is the last series of the page before, as the server's: answering one doesn't shift the rest.
      const after = Number(url.searchParams.get("page_token") || -1);
      const rest = list.filter((item) => item.idx > after);
      const next = rest.length > size ? String(rest[size - 1]?.idx) : "";
      return HttpResponse.json({
        items: rest.slice(0, size),
        next_page_token: next,
      } satisfies S["ImportItemPage"]);
    }),
    op("post", "/me/imports/{id}/apply", async ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const body = await request.text();
      const { revision } = (body ? JSON.parse(body) : {}) as S["ImportApplyRequest"];
      if (revision !== undefined && revision !== revisionOf(found)) {
        return problem(409, "import_changed", "The import changed", "the import changed since that revision");
      }
      const imp = found.import;
      const resumable = (imp.state === "cancelled" || imp.state === "failed") && found.previewed;
      if (imp.state !== "preview" && !resumable) {
        return problem(
          409,
          "import_state",
          "Not in that state",
          "only an import whose preview finished can be applied: in preview, or cancelled or failed after it",
        );
      }
      if (importsOf(db(), found.user_id).some((i) => i !== found && RUNNING.includes(i.import.state))) {
        return problem(
          409,
          "import_running",
          "An import is running",
          "an import of yours is running: wait for it, cancel it or delete it",
        );
      }
      imp.state = "applying";
      delete imp.finished_at;
      delete imp.message;
      imp.progress = { done: found.applied, total: found.items.length };
      commit();
      return HttpResponse.json(view(found), { status: 202 });
    }),
    op("post", "/me/imports/{id}/cancel", ({ params }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const imp = found.import;
      if (!RUNNING.includes(imp.state)) {
        return problem(409, "import_not_running", "Not running", "the import isn't running");
      }
      imp.state = "cancelled";
      delete found.asking;
      imp.finished_at = new Date().toISOString();
      emit("import.finished", { import_id: imp.id, state: imp.state });
      commit();
      return HttpResponse.json(view(found));
    }),
    op("post", "/me/imports/{id}/items/{idx}/resolve", async ({ params, request }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const user = requireUser();
      if (user instanceof Response) return user;
      const body = (await request.json()) as S["ImportResolve"];
      if (!body.skip && !body.entry_id) {
        return problem(400, "invalid_request", "Invalid request", "entry_id or skip: required");
      }
      if (sourceIsBusy(found, [body])) {
        const refused = problem(429, "source_busy", "Source busy", BUSY);
        refused.headers.set("Retry-After", "1");
        return refused;
      }
      return resolveItem(found, user, Number(params.idx), body);
    }),
    op("post", "/me/imports/{id}/attach", ({ params }) => {
      const found = mine(params.id);
      if (found instanceof Response) return found;
      const user = requireUser();
      if (user instanceof Response) return user;
      const imp = found.import;
      if (RUNNING.includes(imp.state)) {
        return problem(409, "import_running", "An import is running", "an import of yours is running");
      }
      if (!["done", "cancelled", "failed"].includes(imp.state) || found.applied < found.items.length) {
        return problem(409, "import_state", "Not in that state", "only an applied import can ask its sources again");
      }
      if (user.role !== "admin" && !user.grants.may_add && !user.grants.may_manage_matches) {
        return problem(422, "not_allowed", "Not allowed", "your account may not add works or fix matches");
      }
      const open = found.items.filter((item) => item.without_source).map((item) => item.idx);
      if (open.length === 0) {
        return problem(409, "import_nothing_to_attach", "Nothing to attach", "no series is without its source");
      }
      found.asking = open;
      imp.state = "applying";
      delete imp.finished_at;
      const total = found.items.filter((item) => item.applied_at).length;
      imp.progress = { done: total - open.length, total };
      commit();
      return HttpResponse.json(view(found), { status: 202 });
    }),
  ];
}
