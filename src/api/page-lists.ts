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
  refresh(client, (query) => {
    if (query.queryKey[1] !== PAGE_LIST) return false;
    // One still on its way may be of any work.
    const data = query.state.data as { work_id: string } | undefined;
    return !workId || !data || data.work_id === workId;
  });
}

/**
 * The same for the lists of one chapter that show its downloaded file, which was downloaded again:
 * a new file has new addresses. Lists read from a source stay: a first download holds the same
 * pages, and asking would only change the addresses of what is being read.
 */
export function refreshFileList(client: QueryClient, chapterId: string | undefined): void {
  refresh(client, (query) => {
    if (query.queryKey[1] !== PAGE_LIST) return false;
    const data = query.state.data as components["schemas"]["ChapterPages"] | undefined;
    return data?.origin === "file" && data.chapter.id === chapterId;
  });
}

function refresh(client: QueryClient, affected: (query: Query) => boolean): void {
  client.removeQueries({ predicate: (query) => affected(query) && query.getObserversCount() === 0 });
  void client.invalidateQueries({ type: "active", predicate: affected });
}

/**
 * The page image addresses of a list, naming the copy they are of. The server's say what they show
 * (`file`, `copy` or `variant_id`) and are left as given: a `copy` may be replaced once it has
 * gone, which a `variant_id` added to it would forbid. A bare address, as an older server gave
 * for the chosen copy, stays the same when another is chosen, and the browser would go on showing
 * the old images it kept: it gets the name. A downloaded file is served whichever copy is named,
 * as long as the name isn't `variant_id`, which asks for the source's.
 */
export function pageUrls(list: components["schemas"]["ChapterPages"]): string[] {
  const name = list.origin === "source" ? "variant_id" : "copy";
  return list.pages.map(({ url }) =>
    /[?&](variant_id|copy|file)=/.test(url) ? url : `${url}${url.includes("?") ? "&" : "?"}${name}=${list.variant.id}`,
  );
}

/**
 * Whether a newer list of a chapter shows the same images as the one on screen: the same copy, as
 * many pages, at the same addresses. A replaced file can have as many pages as the one before it,
 * and only its addresses say so. A first download changes them too, from the source's to the
 * file's, but the file holds the pages that were being read, so they count as the same.
 */
export function samePages(
  shown: components["schemas"]["ChapterPages"],
  newer: components["schemas"]["ChapterPages"],
): boolean {
  if (shown.variant.id !== newer.variant.id || shown.pages.length !== newer.pages.length) return false;
  if (shown.origin === "source" && newer.origin === "file") return true;
  return shown.pages.every((page, i) => page.url === newer.pages[i]?.url);
}

/** The same place in a copy with another number of pages: as far through it, or the start or end screen. */
export function samePlace(page: number, from: number, to: number): number {
  if (page < 0) return page;
  if (page >= from) return to;
  return Math.floor((page * to) / from);
}
