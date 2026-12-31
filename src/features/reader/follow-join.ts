// SPDX-License-Identifier: GPL-3.0-or-later

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useRef } from "react";
import { $api, api } from "@/api/client";
import { useEvent } from "@/api/events-context";
import type { components } from "@/api/schema.gen";
import { type ReaderState, readerState } from "./leave";
import { chapterPagesOptions } from "./strip-viewer";

type ChapterPages = components["schemas"]["ChapterPages"];

/** The chapter as it is now (old IDs answer with the staying work's), in the copy being read if it's still there. */
async function chapterNow(data: ChapterPages): Promise<{ pages: ChapterPages; variant: string | undefined }> {
  const get = async (variant?: string) => {
    const { data: pages } = await api.GET("/chapters/{chapter_id}/pages", {
      params: { path: { chapter_id: data.chapter.id }, query: variant ? { variant_id: variant } : {} },
    });
    return pages as ChapterPages;
  };
  const chosen = await get();
  if (chosen.variant.id === data.variant.id) return { pages: chosen, variant: undefined };
  const same = await get(data.variant.id).catch(() => undefined);
  return same?.variant.id === data.variant.id
    ? { pages: same, variant: data.variant.id }
    : { pages: chosen, variant: undefined };
}

/** What the reader needs about a work, fetched ahead: without it the page being read would be taken down. */
async function prepare(client: QueryClient, pages: ChapterPages): Promise<void> {
  await Promise.all([
    client.ensureQueryData(
      $api.queryOptions("get", "/me/reader-settings", {
        params: { query: { work_id: pages.work_id, source_id: pages.variant.source_id } },
      }),
    ),
    client.ensureQueryData(
      $api.queryOptions("get", "/works/{work_id}", { params: { path: { work_id: pages.work_id } } }),
    ),
  ]).catch(() => undefined);
}

/** How far the long strip on screen is into a page, if it's one that's there. */
export function intoPage(chapterId: string, page: number): number | undefined {
  const strip = document.querySelector('[data-testid="strip-viewer"]');
  const at = strip?.querySelector(`[data-key="${chapterId}:${page}"]`);
  return strip && at ? Math.round(strip.getBoundingClientRect().top - at.getBoundingClientRect().top) : undefined;
}

/**
 * Keeps the open reader on the page being read when its work is joined with another. A chapter
 * that keeps its ID only learns its work and neighbours, in place. One that became another
 * chapter is opened under that ID, at the same page.
 */
export function useFollowJoin(data: ChapterPages, page: number): void {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const latest = useRef({ data, page });
  latest.current = { data, page };
  useEvent("work.joined", async (event) => {
    const before = latest.current.data;
    if (before.work_id !== event.work_id && before.work_id !== event.into) return;
    // Old IDs keep working, so a failure here leaves the reader as it is.
    const now = await chapterNow(before).catch(() => undefined);
    if (!now) return;
    await prepare(queryClient, now.pages);
    // Read on meanwhile: the chapter now open was moved by the event's own patch.
    if (latest.current.data.chapter.id !== before.chapter.id) return;
    const { fromWork } = readerState(router.state.location.state);
    const carried: ReaderState = fromWork ? { fromWork: fromWork === event.work_id ? event.into : fromWork } : {};
    if (now.pages.chapter.id === before.chapter.id) {
      queryClient.setQueriesData<ChapterPages>({ queryKey: ["get", "/chapters/{chapter_id}/pages"] }, (old) => {
        if (old?.chapter.id !== before.chapter.id) return old;
        const { work_id, chapter, prev_chapter_id, next_chapter_id } = now.pages;
        return { ...old, work_id, chapter, prev_chapter_id, next_chapter_id };
      });
      if (fromWork === event.work_id) {
        void navigate({ to: ".", search: true, replace: true, state: { ...carried, continuing: true } });
      }
      return;
    }
    const id = now.pages.chapter.id;
    const at = Math.min(Math.max(0, latest.current.page), Math.max(0, now.pages.pages.length - 1));
    const options = chapterPagesOptions(id);
    const offset = intoPage(before.chapter.id, latest.current.page);
    queryClient.setQueryData(
      now.variant
        ? $api.queryOptions("get", "/chapters/{chapter_id}/pages", {
            params: { path: { chapter_id: id }, query: { variant_id: now.variant } },
          }).queryKey
        : options.queryKey,
      now.pages,
    );
    void navigate({
      to: "/read/$chapterId",
      params: { chapterId: id },
      search: { ...(at ? { page: at } : {}), ...(now.variant ? { variant: now.variant } : {}) },
      replace: true,
      state: { ...carried, ...(offset === undefined ? {} : { offset }) },
    });
  });
}
