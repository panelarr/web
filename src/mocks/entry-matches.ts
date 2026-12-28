// SPDX-License-Identifier: GPL-3.0-or-later

// Matching a series without metadata later, for the mock server: what a match would do, doing
// it (in place, or by joining two works), and taking it back.
import type { components } from "@/api/schema.gen";
import { CATALOG, withinCeiling } from "./catalog";
import { emit } from "./events";
import { askJoins, type JoinsState, joinSide } from "./joins";
import { seriesKey, sourceSeries } from "./sources";
import { entryCandidates, stableUuid, startMatching, type WorksState } from "./works";

type S = components["schemas"];

export interface EntryMatchState {
  /** Per work without an entry: the match asked for and not done. */
  entryRequests: Record<string, { entry_id: string; asked_at: string; state: string }>;
  /** Per work: entries somebody said it isn't. */
  entryRejected: Record<string, string[]>;
  /** Per work that got its entry later: how, and what it was before. */
  entryMatches: Record<
    string,
    { automatic: boolean; matched_at: string; followers: string[]; before: S["WorkSummary"] }
  >;
}

export const initialEntryMatches = (): EntryMatchState => ({
  entryRequests: {},
  entryRejected: {},
  entryMatches: {},
});

type State = Parameters<typeof askJoins>[0] &
  Parameters<typeof joinSide>[0] &
  WorksState &
  JoinsState &
  EntryMatchState & {
    library: Array<{ user_id: string; work_id: string }>;
    users: S["User"][];
    details: Record<string, S["WorkDetails"]>;
  };

export interface Refusal {
  status: number;
  code: string;
  detail: string;
}
const refuse = (status: number, code: string, detail: string): Refusal => ({ status, code, detail });
export const isRefusal = (value: object): value is Refusal => "status" in value && "code" in value;

const summaryOf = (entry: S["CatalogEntry"]): S["CatalogEntrySummary"] => ({
  id: entry.id,
  title: entry.title,
  ...(entry.type ? { type: entry.type } : {}),
  content_rating: entry.content_rating,
  ...(entry.year ? { year: entry.year } : {}),
  ...(entry.cover ? { cover: entry.cover } : {}),
  genres: entry.genres,
  attribution: entry.attribution,
});

const entryOf = (id: string) => CATALOG.find((e) => e.id === id);
const attached = (state: State, workId: string) =>
  (state.matching[workId] ?? []).flatMap((row) => (row.attached ? [row.attached] : []));
const followers = (state: State, workId: string) =>
  (state.users as S["User"][]).filter((u) => state.library.some((e) => e.work_id === workId && e.user_id === u.id));
const keptFor = (state: State, workId: string) => {
  const match = state.entryMatches[workId];
  if (!match) return undefined;
  return followers(state, workId).some((u) => !match.followers.includes(u.id)) ? "added_since" : undefined;
};

export function entryMatchView(state: State, user: S["User"], workId: string): S["WorkEntryMatch"] | undefined {
  const match = state.entryMatches[workId];
  if (!match) return undefined;
  const may = user.role === "admin" || user.grants.may_manage_matches;
  const kept = keptFor(state, workId);
  return {
    automatic: match.automatic,
    matched_at: match.matched_at,
    can_take_back: may && !kept,
    ...(may && kept ? { kept_because: kept } : {}),
  };
}

export function entryState(state: State, user: S["User"], work: S["WorkSummary"]): S["WorkEntryState"] {
  const rejected = state.entryRejected[work.id] ?? [];
  const request = state.entryRequests[work.id];
  const series = attached(state, work.id)[0];
  const requested = request ? entryOf(request.entry_id) : undefined;
  const match = entryMatchView(state, user, work.id);
  return {
    entry_id: work.entry_id,
    ...(match ? { match } : {}),
    ...(request
      ? {
          waiting: {
            state: request.state,
            ...(requested ? { entry: summaryOf(requested) } : {}),
            asked_at: request.asked_at,
          },
        }
      : {}),
    suggestions:
      work.unmatched && series
        ? entryCandidates(series.source_id, series.key).filter(
            (c) =>
              !rejected.includes(c.entry.id) &&
              withinCeiling(c.entry.content_rating, user.grants.content_rating_ceiling),
          )
        : [],
    rejected: rejected.flatMap((id) => {
      const entry = entryOf(id);
      return entry ? [summaryOf(entry)] : [];
    }),
  };
}

export function previewEntry(
  state: State,
  user: S["User"],
  work: S["WorkSummary"],
  entryId: string,
): S["WorkEntryPreview"] | Refusal {
  if (!work.unmatched) return refuse(409, "has_entry", "the work has a catalogue entry already");
  const entry = entryOf(entryId);
  if (!entry || !withinCeiling(entry.content_rating, user.grants.content_rating_ceiling)) {
    return refuse(404, "not_found", "no such entry");
  }
  const other = state.works.find((w) => w.entry_id === entryId);
  const reasons: string[] = [];
  if (followers(state, work.id).some((u) => !withinCeiling(entry.content_rating, u.grants.content_rating_ceiling))) {
    reasons.push("hides_work");
  }
  let apart = false;
  if (other) {
    apart = state.joins.some((j) => j.state === "apart" && j.kept.work_id === other.id && j.joined.work_id === work.id);
    const theirs = attached(state, other.id);
    if (attached(state, work.id).some((s) => theirs.some((t) => t.source_id === s.source_id && t.key !== s.key))) {
      reasons.push("different_series");
    }
  }
  const outcome = apart ? "apart" : reasons.length > 0 ? "held" : other ? "join" : "match";
  const admin = user.role === "admin";
  return {
    entry: summaryOf(entry),
    outcome,
    ...(other ? { into: other.id, into_title: other.title } : {}),
    ...(admin ? { reasons } : {}),
    revision: stableUuid(
      JSON.stringify([work, entry.id, outcome, other?.id, attached(state, work.id).map((s) => s.key), reasons]),
    ),
  };
}

/** Lists the pair for an admin or, with ask, has it joined. */
function propose(state: State, work: S["WorkSummary"], into: string, reasons: string[], ask: boolean, force: boolean) {
  state.joins = state.joins.filter((j) => j.joined.work_id !== work.id);
  const join: S["WorkJoin"] = {
    id: stableUuid(`entry-join|${work.id}`),
    state: "found",
    reasons,
    kept: joinSide(state, into),
    joined: joinSide(state, work.id),
    revision: "r1",
    automatic: false,
    forced: false,
    found_at: new Date().toISOString(),
  };
  state.joins.push(join);
  if (ask) askJoins(state, [join], { force });
}

export function setEntry(
  state: State,
  user: S["User"],
  work: S["WorkSummary"],
  body: S["SetWorkEntryRequest"],
): S["WorkEntryResult"] | Refusal {
  const admin = user.role === "admin";
  if (body.force && !admin) return refuse(403, "admin_required", "only an admin may force a match");
  if (!work.unmatched && work.entry_id === body.entry_id) return { state: "matched" };
  const plan = previewEntry(state, user, work, body.entry_id);
  if (isRefusal(plan)) return plan;
  if (plan.revision !== body.revision) return refuse(409, "match_changed", "something changed since the preview");
  if (plan.outcome === "apart") return refuse(409, "kept_apart", "an admin keeps these apart");
  if (plan.outcome === "held" && admin && !body.force) return refuse(409, "match_held", "there are reasons against it");
  const held = plan.outcome === "held" && !admin;
  const request = { entry_id: body.entry_id, asked_at: new Date().toISOString() };
  if (plan.into) {
    state.entryRequests[work.id] = { ...request, state: held ? "waiting" : "joining" };
    const reasons = previewEntry(state, { ...user, role: "admin" }, work, body.entry_id);
    propose(state, work, plan.into, isRefusal(reasons) ? [] : (reasons.reasons ?? []), !held, body.force === true);
    emit("work.updated", { work_id: work.id });
    return held ? { state: "waiting" } : { state: "joining", into: plan.into };
  }
  if (held) {
    state.entryRequests[work.id] = { ...request, state: "waiting" };
    emit("work.updated", { work_id: work.id });
    return { state: "waiting" };
  }
  takeEntry(state, work, body.entry_id, false);
  return { state: "matched" };
}

/** Gives a work its entry: only the work's own row changes. */
export function takeEntry(state: State, work: S["WorkSummary"], entryId: string, automatic: boolean): void {
  const entry = entryOf(entryId);
  if (!entry) return;
  state.entryMatches[work.id] = {
    automatic,
    matched_at: new Date().toISOString(),
    followers: followers(state, work.id).map((u) => u.id),
    before: { ...work },
  };
  delete state.entryRequests[work.id];
  delete work.unmatched;
  Object.assign(work, {
    entry_id: entry.id,
    title: entry.title,
    content_rating: entry.content_rating,
    ...(entry.type ? { type: entry.type } : {}),
    ...(entry.year ? { year: entry.year } : {}),
    cover_url: `/api/v1/works/${work.id}/cover`,
  });
  emit("work.updated", { work_id: work.id });
}

function rejectFor(state: State, workId: string, entryId: string): void {
  const list = state.entryRejected[workId] ?? [];
  if (!list.includes(entryId)) state.entryRejected[workId] = [...list, entryId];
}

/** "Not this one": also withdraws a match to it that waits. */
export function rejectEntry(state: State, work: S["WorkSummary"], entryId: string): Refusal | undefined {
  if (!work.unmatched) return refuse(409, "has_entry", "the work has a catalogue entry already");
  if (state.entryRequests[work.id]?.entry_id === entryId) withdraw(state, work.id);
  rejectFor(state, work.id, entryId);
  emit("work.updated", { work_id: work.id });
  return undefined;
}

function withdraw(state: State, workId: string): void {
  delete state.entryRequests[workId];
  state.joins = state.joins.filter((j) => j.joined.work_id !== workId || j.state === "joined");
}

export function takeBack(state: State, user: S["User"], work: S["WorkSummary"], force: boolean): Refusal | undefined {
  if (force && user.role !== "admin") return refuse(403, "admin_required", "only an admin may force this");
  const request = state.entryRequests[work.id];
  if (request) {
    withdraw(state, work.id);
    rejectFor(state, work.id, request.entry_id);
  } else {
    const match = state.entryMatches[work.id];
    if (!match) return refuse(404, "no_match", "there is no match to take back");
    if (keptFor(state, work.id) && !force) return refuse(409, "match_kept", "somebody else added the series since");
    rejectFor(state, work.id, work.entry_id);
    delete state.entryMatches[work.id];
    delete work.type;
    delete work.year;
    Object.assign(work, match.before);
  }
  emit("work.updated", { work_id: work.id });
  return undefined;
}

export function waitingMatches(state: State): S["EntryMatchRequest"][] {
  return Object.entries(state.entryRequests).flatMap(([workId, request]) => {
    const work = state.works.find((w) => w.id === workId);
    const entry = entryOf(request.entry_id);
    const paired = state.joins.some((j) => j.joined.work_id === workId && j.state !== "apart");
    return work && entry && !paired && request.state === "waiting"
      ? [{ work, entry: summaryOf(entry), asked_at: request.asked_at }]
      : [];
  });
}

/** The IDs of the `matching` scenarios' works, for tests. */
export const MATCHING = {
  /** Without metadata, and no likely entry has a work: matched in place. */
  alone: stableUuid("matching|alone"),
  /** Without metadata; its likely entry is `there`'s: joined into it. */
  twin: stableUuid("matching|twin"),
  /** The work that has that entry. */
  there: stableUuid("matching|there"),
} as const;

function seedWork(state: State, userId: string, work: S["WorkSummary"], sourceId: string, i: number): void {
  const series = sourceSeries(sourceId, i);
  if (!series) return;
  state.works.push(work);
  startMatching(state, work);
  for (const row of state.matching[work.id] ?? []) {
    row.status = "no_match";
    if (row.source.id !== sourceId) continue;
    row.status = "matched";
    row.attached = {
      id: stableUuid(`${work.id}|${sourceId}`),
      source_id: sourceId,
      key: seriesKey(i),
      title: series.title,
      state: "attached",
      origin: "manual",
      score: 1,
      priority: 0,
      evidence: { title_score: 1, source_authors: series.authors, authors_match: false },
    };
  }
  if (work.unmatched) {
    state.details[work.id] = {
      ...(series.description ? { description: series.description } : {}),
      alt_titles: series.alt_titles,
      authors: series.authors,
      artists: series.artists,
      genres: series.genres,
    };
  }
  state.library.push({
    user_id: userId,
    work_id: work.id,
    ...{ added_at: "2026-11-02T10:00:00Z", new_chapters: 0, auto_download: false },
  });
}

/** Two series without metadata and the work one of them turns out to be, followed by the user. */
export function seedMatching(state: State, userId: string): void {
  const unmatched = (id: string, sourceId: string, i: number): void =>
    seedWork(
      state,
      userId,
      {
        id,
        entry_id: "",
        unmatched: true,
        title: sourceSeries(sourceId, i)?.title ?? "",
        content_rating: "unknown",
        status: "releasing",
        attached_sources: 1,
      },
      sourceId,
      i,
    );
  unmatched(MATCHING.alone, "example:1001", 900);
  unmatched(MATCHING.twin, "example:1002", 0);
  const entry = CATALOG[0];
  if (!entry) return;
  seedWork(
    state,
    userId,
    {
      id: MATCHING.there,
      entry_id: entry.id,
      title: entry.title,
      content_rating: entry.content_rating,
      cover_url: `/api/v1/catalog/entries/${entry.id}/cover`,
      attached_sources: 1,
    },
    "example:1001",
    0,
  );
}
