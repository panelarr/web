// SPDX-License-Identifier: GPL-3.0-or-later

import type { QueryClient } from "@tanstack/react-query";
import { $api } from "@/api/client";
import type { components } from "@/api/schema.gen";
import type { OutcomeTab } from "./imports-search";

export type Import = components["schemas"]["Import"];
export type ImportItem = components["schemas"]["ImportItem"];
export type ImportOutcome = components["schemas"]["ImportOutcome"];
export type ImportState = components["schemas"]["ImportState"];
export type ImportResult = components["schemas"]["ImportResult"];

/** The largest file the server takes, a backup or a list. */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

/** Each tab's label and what it means, for a backup and for a list (which names no sources). */
export const OUTCOMES: Record<OutcomeTab, { label: string; hint: string; listHint?: string }> = {
  ready: {
    label: "Ready",
    hint: "These go into your library, with the backup's source where Panelarr has it.",
    listHint: "These go into your library.",
  },
  in_library: {
    label: "Already in library",
    hint: "Already in your library: only their read chapters and bookmarks come along.",
  },
  needs_choice: {
    label: "Needs a choice",
    hint: "Several catalogue entries could be these: choose the right one for each, or skip it.",
    listHint:
      "Panelarr can't tell which work these are (two may share the title, or something speaks against the match): choose the right one for each, or skip it.",
  },
  not_found: {
    label: "Not found",
    hint: "The catalogue has nothing that matches these: search it for the right work, or skip them.",
  },
  source_missing: {
    label: "Source missing",
    hint: "These are imported through the catalogue, without the backup's source: Panelarr doesn't have it.",
  },
  not_allowed: {
    label: "Not allowed",
    hint: "Your account may not add these, or may not use their source.",
    listHint: "Your account may not add these.",
  },
};

export const STATE_LABELS: Record<ImportState, string> = {
  draft: "Draft",
  previewing: "Matching series",
  preview: "Ready to review",
  applying: "Importing",
  done: "Imported",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function isList(item: Import): boolean {
  return item.format === "list";
}

/** What one entry of an import is called: a list names titles, a backup has series. */
export function countItems(item: Import, n: number): string {
  return isList(item) ? plural(n, "title") : plural(n, "series", "series");
}

export function stateLabel(item: Import): string {
  return isList(item) && item.state === "previewing" ? "Matching titles" : STATE_LABELS[item.state];
}

/** How an import arrived. */
const ORIGIN_LABELS: Record<NonNullable<Import["origin"]>, string> = {
  file: "From a file",
  assistant: "From an assistant",
  api: "From another app",
};

/** "List · From an assistant". Older imports don't say how they arrived. */
export function originLabel(item: Import): string {
  return [isList(item) ? "List" : "Backup", item.origin ? ORIGIN_LABELS[item.origin] : ""].filter(Boolean).join(" · ");
}

/** Series or titles the preview hasn't matched yet. */
export function unmatched(item: Import): number {
  return item.outcomes.find((o) => o.outcome === "pending")?.series ?? 0;
}

/** Whether choosing a title's work now adds it to the library at once: the import was applied, or stopped applying. */
export function appliesAtOnce(item: Import): boolean {
  const applied = item.state === "done" || item.state === "failed" || item.state === "cancelled";
  return applied && unmatched(item) === 0;
}

/** A list whose matching stopped early: it takes no choices until it was matched again. */
export function isUnfinishedList(item: Import): boolean {
  return isList(item) && (item.state === "cancelled" || item.state === "failed") && unmatched(item) > 0;
}

/** An import that's still working (another one can't start meanwhile). */
export function isRunning(state: ImportState): boolean {
  return state === "previewing" || state === "applying";
}

/** What apply did with a series, as a short label. */
export const RESULT_LABELS: Record<ImportResult, string> = {
  applied: "Imported",
  already_imported: "Already imported",
  skipped: "Skipped",
};

/**
 * Whether the import can be applied from here: once its preview finished, and not while it
 * runs or after it's done. A cancelled or failed apply resumes. The server decides; this only
 * picks which button to show.
 */
export function applyAction(item: Import): "apply" | "resume" | undefined {
  if (item.state === "preview") return "apply";
  if (item.state !== "cancelled" && item.state !== "failed") return undefined;
  // Stopped while matching: there is nothing to apply.
  return unmatched(item) > 0 ? undefined : "resume";
}

/**
 * The server's messages for a backup's series that need a choice because their source didn't
 * answer: matching again takes exactly these, and the import doesn't count them.
 */
const UNANSWERED = new Set([
  "the source didn't answer for this series, so only the backup's title was looked up: choose the work, or match again later",
  "the source had stopped answering, so it wasn't asked about this series: choose the work, or match again later",
  "the source didn't answer in time, so only the backup's title was looked up: choose the work",
]);

export function isUnanswered(row: ImportItem): boolean {
  return row.outcome === "needs_choice" && !row.result && UNANSWERED.has(row.message ?? "");
}

/**
 * What apply would bring in now, and what still needs an answer. Skipped titles count for
 * neither, and applied again after matching again, only what's new goes in.
 */
export function applyCounts(item: Import): { going: number; open: number } {
  const left = (...outcomes: string[]) =>
    item.outcomes.reduce((n, o) => (outcomes.includes(o.outcome) ? n + o.series - (o.skipped ?? 0) : n), 0);
  const done = item.results.reduce((n, r) => (r.result === "skipped" ? n : n + r.series), 0);
  return {
    going: Math.max(0, left("ready", "in_library", "source_missing") - done),
    open: left("needs_choice", "not_found"),
  };
}

/**
 * Whether the run going on only asks sources again: it starts once apply has nothing left to go
 * through, which is what tells it from a resumed apply.
 */
export function isAskingSources(item: Import): boolean {
  return item.state === "applying" && (item.without_source ?? 0) > 0 && applyCounts(item).going === 0;
}

/** Whether a series' work can be chosen by hand: it needs one, or it was skipped. */
export function canChoose(row: ImportItem): boolean {
  if (row.result === "skipped") return true;
  return !row.result && (row.outcome === "needs_choice" || row.outcome === "not_found");
}

/** A user keeps at most 20 imports, so the first page (50) holds them all. */
export const importsQuery = () => $api.queryOptions("get", "/me/imports");
export const importQuery = (id: string) => $api.queryOptions("get", "/me/imports/{id}", { params: { path: { id } } });

/** Every import query (the list, one import, its pages of series) is stale. */
export function invalidateImports(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => typeof query.queryKey[1] === "string" && query.queryKey[1].startsWith("/me/imports"),
  });
}

/** "1 series", "3 series"; "1 chapter", "2 chapters". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** "12.5 MB" */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
