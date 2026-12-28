// SPDX-License-Identifier: GPL-3.0-or-later

import { type InfiniteData, type QueryClient, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { $api, api } from "@/api/client";
import { MANUAL } from "@/api/events";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { limitSourceRequest } from "./search-limit";

export type SearchSource = components["schemas"]["SearchSource"];
export type SearchSeries = components["schemas"]["SearchSeries"];
export type Series = components["schemas"]["SourceSeries"];
type Page = components["schemas"]["SourceSeriesPage"];

/** How many sources one search asks. */
export const MAX_PICKED = 5;

const PICKED_KEY = "panelarr-search-sources";
const RESULTS = "source-search";
const SERIES = "source-series";

export function useMayAdd(): boolean {
  const { user } = useMe();
  return user.role === "admin" || user.grants.may_add;
}

/** The sources the user may search: none are asked for by somebody who may not add series. */
export function useSearchSources() {
  const mayAdd = useMayAdd();
  return $api.useQuery("get", "/search/sources", {}, { enabled: mayAdd });
}

/** The sources last searched on this device. */
export function rememberedSources(): string[] | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PICKED_KEY) ?? "null");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : undefined;
  } catch {
    return undefined;
  }
}

export function rememberSources(ids: string[]) {
  try {
    localStorage.setItem(PICKED_KEY, JSON.stringify(ids));
  } catch {
    // No storage (private browsing): the choice lasts while the page does.
  }
}

/**
 * What a source answered stays until it is asked again on purpose: not on reconnect, on
 * coming back from a result, or when something else changed. Nothing is retried by itself,
 * since every attempt is a request to the source.
 */
const FROM_SOURCE = {
  staleTime: Number.POSITIVE_INFINITY,
  retry: false,
  retryOnMount: false,
  refetchOnReconnect: false,
  meta: MANUAL,
} as const;

/** One source's results, a page at a time. Stops with the page, when nothing shows them any more. */
export function useSourceSearch(sourceId: string, query: string) {
  return useInfiniteQuery({
    queryKey: [RESULTS, sourceId, query],
    ...FROM_SOURCE,
    initialPageParam: 1,
    // A source may claim more pages and answer them empty: that is the end.
    getNextPageParam: (last: Page, all: Page[]) =>
      last.has_next_page && last.series.length > 0 ? all.length + 1 : undefined,
    queryFn: ({ pageParam, signal }) =>
      limitSourceRequest(sourceId, signal, async () => {
        const { data } = await api.POST("/search/sources/{source_id}", {
          params: { path: { source_id: sourceId } },
          body: { query, page: pageParam },
          signal,
        });
        return data as Page;
      }),
  });
}

/**
 * Called when a search is submitted: what was answered before is forgotten, and the sources of
 * this one that are on the page already are asked again (stopping what's still running).
 */
export function searchAgain(client: QueryClient, query: string, sources: string[]) {
  client.removeQueries({ queryKey: [RESULTS], type: "inactive" });
  void client.resetQueries({
    queryKey: [RESULTS],
    predicate: (q) => q.queryKey[2] === query && sources.includes(q.queryKey[1] as string),
  });
}

export function useSourceSeries(sourceId: string, key: string) {
  return useQuery({
    queryKey: [SERIES, sourceId, key],
    ...FROM_SOURCE,
    // Opened again later, it is read again: its chapters may have changed.
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      limitSourceRequest(sourceId, signal, async () => {
        const { data } = await api.GET("/search/sources/{source_id}/series", {
          params: { path: { source_id: sourceId }, query: { key } },
          signal,
        });
        return data as SearchSeries;
      }),
  });
}

/** Puts a series that was just added on the results already shown, without asking the source. */
export function markAdded(client: QueryClient, sourceId: string, key: string, workId: string) {
  const mark = (series: Series): Series =>
    series.key === key ? { ...series, work: { work_id: workId, in_library: true } } : series;
  client.setQueriesData<InfiniteData<Page>>({ queryKey: [RESULTS, sourceId] }, (old) =>
    old ? { ...old, pages: old.pages.map((page) => ({ ...page, series: page.series.map(mark) })) } : old,
  );
  client.setQueryData<SearchSeries>([SERIES, sourceId, key], (old) =>
    old ? { ...old, series: mark(old.series) } : old,
  );
}
