// SPDX-License-Identifier: GPL-3.0-or-later

// Matching a series without metadata to its catalogue entry: what the dialog, the series page
// and the admin's list share.
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { errorMessage, isApiError } from "@/api/errors";
import { LIBRARY_INDEX_KEY } from "@/features/catalog/library-index";

const CHANGED = ["/works", "/library", "/catalog", "/system/joins", "/system/entry-matches"];

/**
 * Reads again everything a match can change. Not the preview a person is looking at: what they
 * confirm has to stay what they read, and the server refuses it if it isn't so any more.
 */
export function refreshMatching(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: LIBRARY_INDEX_KEY });
  void queryClient.invalidateQueries({ queryKey: ["history"] });
  return queryClient.invalidateQueries({
    predicate: ({ queryKey: [, path] }) =>
      typeof path === "string" &&
      path !== "/works/{work_id}/entry/preview" &&
      CHANGED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
  });
}

/** No answer, or a failure on the way: the server may have done it. Not when the catalogue failed. */
export function unanswered(error: unknown): boolean {
  if (!isApiError(error)) return true;
  if (error.code.startsWith("meta_")) return false;
  return error.status < 400 || error.status >= 500;
}

/** Why the server refused, in plain words. */
export function refusal(error: unknown): string {
  if (!isApiError(error)) return errorMessage(error);
  if (error.code.startsWith("meta_")) {
    return `The catalogue couldn't be asked, so nothing was changed. ${errorMessage(error)}`;
  }
  const words: Record<string, string> = {
    match_changed: "Something changed since you looked, so nothing was done. Check it again.",
    match_held: "A reason against this match appeared, so nothing was done. Check it again.",
    kept_apart: "An admin keeps these two series apart. Nothing was changed.",
    has_entry: "Somebody matched this series meanwhile.",
    match_kept:
      "It can't be taken back any more: since the match, somebody else added the series or another one was joined into it.",
    no_match: "There is nothing to take back any more.",
    admin_required: "Only an admin may do that.",
    grant_required: "You may not change matches.",
    not_found: "This series or entry isn't there any more.",
  };
  return words[error.code] ?? errorMessage(error);
}

/** The series as it is now; the ID differs once it was joined into another. */
export async function readWork(workId: string) {
  const { data } = await api.GET("/works/{work_id}", { params: { path: { work_id: workId } } });
  if (!data) throw new Error("The server answered without data.");
  return data;
}

export async function readEntryState(workId: string) {
  const { data } = await api.GET("/works/{work_id}/entry", { params: { path: { work_id: workId } } });
  if (!data) throw new Error("The server answered without data.");
  return data;
}
