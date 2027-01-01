// SPDX-License-Identifier: GPL-3.0-or-later

import { useThrottledCallback } from "@tanstack/react-pacer";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { notePlace, savePlace } from "@/api/places";
import type { components } from "@/api/schema.gen";

/**
 * Saves where the reader is, at most every few seconds while reading, and right away when
 * the page is hidden or the reader closes. The last page marks the chapter read (server).
 * The chapter can change while the reader stays open (a long strip reads on into the next
 * one): the one left behind is saved right away too.
 */
export function useProgressSaver(list: components["schemas"]["ChapterPages"]) {
  const chapterId = list.chapter.id;
  const queryClient = useQueryClient();
  const throttled = useThrottledCallback((id: string) => void savePlace(queryClient, id), { wait: 2000 });

  useEffect(() => {
    // The tab may be gone in a moment: only what was just read goes out.
    const flush = () => void savePlace(queryClient, chapterId, true);
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flush);
    return () => {
      void savePlace(queryClient, chapterId);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flush);
    };
  }, [queryClient, chapterId]);

  return (page: number, now = false) => {
    if (list.pages.length === 0) return;
    notePlace(queryClient, list, page);
    if (now) void savePlace(queryClient, chapterId);
    else throttled(chapterId);
  };
}
