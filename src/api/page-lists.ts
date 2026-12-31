// SPDX-License-Identifier: GPL-3.0-or-later

// A chapter's page list says which copy is read and where its page images are. Which copy that is
// changes with a pin, a priority, a source attached, detached or turned off, and the lists are kept
// (see MANUAL in events.ts), so those changes have to say so here.
import type { Query, QueryClient } from "@tanstack/react-query";
import type { components } from "./schema.gen";

export const PAGE_LIST = "/chapters/{chapter_id}/pages";

/**
 * Forgets the page lists of a work (of every work when none is named) that nothing shows, so that
 * they're asked for again when opened, and asks again now for those on screen: the reader swaps to
 * the new copy where it is.
 */
export function refreshPageLists(client: QueryClient, workId?: string): void {
  const affected = (query: Query) => {
    if (query.queryKey[1] !== PAGE_LIST) return false;
    // One still on its way may be of any work.
    const data = query.state.data as { work_id: string } | undefined;
    return !workId || !data || data.work_id === workId;
  };
  client.removeQueries({ predicate: (query) => affected(query) && query.getObserversCount() === 0 });
  void client.invalidateQueries({ type: "active", predicate: affected });
}

/**
 * The page image addresses of a list, naming the copy they are of. The server leaves the chosen
 * copy out, so its addresses stay the same when another is chosen, and the browser would go on
 * showing the old images it kept. A downloaded file is served whichever copy is named, as long as
 * the name isn't `variant_id`, which asks for the source's.
 */
export function pageUrls(list: components["schemas"]["ChapterPages"]): string[] {
  const name = list.origin === "source" ? "variant_id" : "copy";
  return list.pages.map(({ url }) =>
    url.includes("variant_id=") ? url : `${url}${url.includes("?") ? "&" : "?"}${name}=${list.variant.id}`,
  );
}

/** The same place in a copy with another number of pages: as far through it, or the start or end screen. */
export function samePlace(page: number, from: number, to: number): number {
  if (page < 0) return page;
  if (page >= from) return to;
  return Math.floor((page * to) / from);
}
