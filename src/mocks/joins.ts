// SPDX-License-Identifier: GPL-3.0-or-later

// Works that became one, for the mock server: pairs the admin decides about, the task that
// joins them a pair at a time, and the old IDs that keep answering afterwards.
import type { components } from "@/api/schema.gen";
import { CATALOG } from "./catalog";
import { unifiedChapters } from "./chapters";
import { emit } from "./events";
import { taskEvent } from "./jobs";
import { sourceSeries } from "./sources";
import { matchSeries, stableUuid, type WorksState } from "./works";

type S = components["schemas"];

export type MockJoin = S["WorkJoin"];

export interface JoinsState {
  joins: MockJoin[];
  joinAutomatic: boolean;
  /** The instance's content limit. */
  catalogSettings: S["CatalogSettings"];
  /** Works that were joined: old ID to the one that stayed. */
  joinedInto: Record<string, string>;
  /** Chapters that became another one when their works were joined. */
  chapterAliases: Record<string, string>;
}

type State = Parameters<typeof unifiedChapters>[0] &
  WorksState &
  JoinsState & {
    library: Array<{ user_id: string; work_id: string }>;
    users: Array<{ id: string }>;
    entryRequests?: Record<string, unknown>;
    tasks: S["Task"][];
  };

export const initialJoins = (): JoinsState => ({
  joins: [],
  joinAutomatic: false,
  catalogSettings: { hide_unrated: false },
  joinedInto: {},
  chapterAliases: {},
});

/** A side's numbers, as the list shows them now. */
export function joinSide(state: State, workId: string): S["WorkJoinSide"] {
  const work = state.works.find((w) => w.id === workId);
  const user = state.users[0]?.id ?? "";
  return {
    work_id: workId,
    title: work?.title ?? "",
    followers: state.library.filter((e) => e.work_id === workId).length,
    chapters: unifiedChapters(state, workId, user).length,
    files: 0,
    sources: (state.matching[workId] ?? []).filter((row) => row.attached).length,
    ...(work?.unmatched ? { unmatched: true } : {}),
  };
}

/** A work with one attached series, followed by the given users. */
function seedWork(state: State, entry: number, id: string, title: string, source: string, followers: number): void {
  const found = CATALOG[entry];
  if (!found) return;
  state.works.push({
    id,
    // The joined one had an entry of its own, since merged into this one.
    entry_id: found.id,
    title,
    content_rating: found.content_rating,
    cover_url: `/api/v1/catalog/entries/${found.id}/cover`,
    attached_sources: 1,
  });
  state.matching[id] = state.sources
    .filter((s) => s.id === source)
    .map((s) => {
      const attached = sourceSeries(s.id, entry) ? matchSeries(s.id, entry, entry, "attached", "auto") : undefined;
      return {
        source: s,
        status: "matched",
        queries: [],
        candidates: [],
        ...(attached ? { attached: { ...attached, id: stableUuid(`${id}|${s.id}`) } } : {}),
      };
    });
  for (const user of state.users.slice(0, followers)) state.library.push(followed(user.id, id));
}

const followed = (user_id: string, work_id: string) => ({
  user_id,
  work_id,
  added_at: "2026-11-02T10:00:00Z",
  new_chapters: 0,
  auto_download: false,
});

/** The IDs of the seeded pairs' works, for tests. */
export const joinWorkId = (entry: number, which: "kept" | "joined") => stableUuid(`join-work|${entry}|${which}`);

/**
 * Four pairs: two that are safe, one left apart for different series and one the admin keeps
 * apart. Each is a catalogue title the library has twice.
 */
export function seedJoins(state: State): void {
  const pairs: Array<{ reasons: string[]; state: "found" | "apart" }> = [
    { reasons: [], state: "found" },
    { reasons: ["different_series"], state: "found" },
    { reasons: [], state: "found" },
    { reasons: [], state: "apart" },
  ];
  pairs.forEach((pair, i) => {
    const entry = CATALOG[i];
    if (!entry) return;
    const kept = joinWorkId(i, "kept");
    const joined = joinWorkId(i, "joined");
    seedWork(state, i, kept, entry.title, "example:1001", 2);
    // Not every made-up source has every series.
    seedWork(
      state,
      i,
      joined,
      `${entry.title} (old listing)`,
      sourceSeries("example:1002", i) ? "example:1002" : "example:1001",
      1,
    );
    state.joins.push({
      id: stableUuid(`join|${i}`),
      state: pair.state,
      reasons: pair.reasons,
      kept: joinSide(state, kept),
      joined: joinSide(state, joined),
      revision: "r1",
      automatic: false,
      forced: false,
      found_at: `2026-12-2${i}T08:00:00Z`,
    });
  });
}

/** The pairs as the list gives them: counts as they are now, none once joined. */
export function listed(state: State, join: MockJoin): MockJoin {
  if (join.state === "joined") return join;
  return { ...join, kept: joinSide(state, join.kept.work_id), joined: joinSide(state, join.joined.work_id) };
}

export function joinCounts(joins: MockJoin[]): S["WorkJoinCounts"] {
  const count = (test: (j: MockJoin) => boolean) => joins.filter(test).length;
  return {
    safe: count((j) => j.state === "found" && j.reasons.length === 0),
    held: count((j) => j.state === "found" && j.reasons.length > 0),
    queued: count((j) => j.state === "asked"),
    apart: count((j) => j.state === "apart"),
    joined: count((j) => j.state === "joined"),
  };
}

/** Marks the pairs with a new task that joins them. */
export function askJoins(state: State, joins: MockJoin[], options: { force?: boolean; automatic?: boolean } = {}) {
  const at = new Date().toISOString();
  const task: S["Task"] = {
    id: crypto.randomUUID(),
    kind: "works.join",
    state: "queued",
    priority: options.automatic ? -10 : -1,
    attempts: 0,
    max_attempts: 30,
    run_after: at,
    payload: {},
    created_at: at,
    progress: { phase: "joining", done: 0, total: joins.length, unit: "pairs" },
  };
  state.tasks.push(task);
  for (const join of joins) {
    Object.assign(join, { state: "asked", task_id: task.id, forced: options.force === true });
    join.automatic = options.automatic === true;
    delete join.problem;
  }
  taskEvent("task.queued", task);
  return task;
}

/** Moves the joined work's series, followers and chapters to the one that stays. */
function join(state: State, pair: MockJoin): void {
  const from = pair.joined.work_id;
  const into = pair.kept.work_id;
  const user = state.users[0]?.id ?? "";
  const before = unifiedChapters(state, from, user).map((c) => c.chapter);
  const rows = state.matching[into] ?? [];
  for (const row of state.matching[from] ?? []) {
    if (!row.attached) continue;
    const at = rows.findIndex((r) => r.source.id === row.source.id && !r.attached);
    if (at >= 0) rows[at] = row;
    else rows.push(row);
  }
  state.matching[into] = rows;
  delete state.matching[from];
  const after = unifiedChapters(state, into, user).map((c) => c.chapter);
  for (const chapter of before) {
    const now = after.find((c) => c.number === chapter.number && c.title === chapter.title);
    const same = after.find((c) => c.number === chapter.number);
    const staying = chapter.number === undefined ? now : same;
    if (staying && staying.id !== chapter.id) state.chapterAliases[chapter.id] = staying.id;
  }
  const followers = new Set(state.library.filter((e) => e.work_id === into).map((e) => e.user_id));
  state.library = state.library.filter((e) => {
    if (e.work_id !== from) return true;
    if (followers.has(e.user_id)) return false;
    e.work_id = into;
    return true;
  });
  state.works = state.works.filter((w) => w.id !== from);
  const kept = state.works.find((w) => w.id === into);
  if (kept) kept.attached_sources = rows.filter((row) => row.attached).length;
  state.joinedInto[from] = into;
  delete state.entryRequests?.[from];
  Object.assign(pair, {
    state: "joined",
    joined_at: new Date().toISOString(),
    kept: { work_id: into, title: pair.kept.title },
    joined: { work_id: from, title: pair.joined.title },
  });
  delete pair.revision;
  delete pair.task_id;
  emit("work.joined", { work_id: from, into });
}

/** One step of the joining tasks: a task starts, or joins its next pair. */
export function tickJoins(state: State): boolean {
  const task = state.tasks.find((t) => t.kind === "works.join" && (t.state === "queued" || t.state === "running"));
  if (!task) return false;
  const total = task.progress?.total ?? 0;
  if (task.state === "queued") {
    task.state = "running";
    task.attempts = 1;
    taskEvent("task.started", task);
    return true;
  }
  const next = state.joins.find((j) => j.state === "asked" && j.task_id === task.id);
  if (next) {
    join(state, next);
    const left = state.joins.filter((j) => j.state === "asked" && j.task_id === task.id).length;
    task.progress = { phase: "joining", done: total - left, total, unit: "pairs" };
    taskEvent("task.progress", task);
    if (left > 0) return true;
  }
  task.state = "succeeded";
  task.finished_at = new Date().toISOString();
  taskEvent("task.updated", task);
  return true;
}
