// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useRef } from "react";
import { SourceIcon } from "@/components/source-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Cover } from "@/features/catalog/cover";
import { EntryGrid } from "@/features/catalog/entry-card";
import { type SearchSource, type Series, useSourceSearch } from "./search";
import { SourceError } from "./source-error";

/** One source's answer to a search, with its own loading, error and next pages. */
export function SourceResults({ source, query }: { source: SearchSource; query: string }) {
  const results = useSourceSearch(source.id, query);
  // Sources shift their lists between pages: a series is shown once.
  const series = [
    ...new Map(results.data?.pages.flatMap((page) => page.series).map((item) => [item.key, item])).values(),
  ];
  const heading = `results-${source.id}`;
  const loading = results.isPending && results.isFetching;
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby={heading} className="grid grid-cols-1 gap-3">
      <h2 ref={title} id={heading} tabIndex={-1} className="flex min-w-0 items-center gap-2 text-lg font-semibold">
        <SourceIcon name={source.name} url={source.icon_url} className="size-7" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{source.name}</span>
        <Badge variant="outline" className="uppercase">
          {source.lang}
        </Badge>
      </h2>
      {/* Always there, so a screen reader hears it change. */}
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {loading ? (
          <span className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Searching {source.name}…
          </span>
        ) : results.data ? (
          series.length === 0 ? (
            `Nothing found on ${source.name}. Try another title.`
          ) : (
            <span className="sr-only">
              {series.length} {series.length === 1 ? "result" : "results"} from {source.name}
            </span>
          )
        ) : null}
      </p>
      {results.error && !results.data ? (
        <SourceError
          error={results.error}
          at={results.errorUpdatedAt}
          source={source.name}
          onRetry={() => {
            // The notice goes while the source is asked: the focus stays on its section.
            title.current?.focus();
            void results.refetch();
          }}
        />
      ) : null}
      {series.length > 0 ? (
        <EntryGrid>
          {series.map((item) => (
            <li key={item.key} className="min-w-0">
              <ResultCard sourceId={source.id} series={item} />
            </li>
          ))}
        </EntryGrid>
      ) : null}
      {results.isFetchNextPageError ? (
        <SourceError
          error={results.error}
          at={results.errorUpdatedAt}
          source={source.name}
          onRetry={() => void results.fetchNextPage()}
        />
      ) : results.hasNextPage ? (
        <Button
          variant="outline"
          className="justify-self-center"
          disabled={results.isFetchingNextPage}
          onClick={() => void results.fetchNextPage()}
        >
          {results.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
          More from {source.name}
        </Button>
      ) : null}
    </section>
  );
}

function ResultCard({ sourceId, series }: { sourceId: string; series: Series }) {
  return (
    <Link
      to="/browse/sources/preview"
      search={{ source: sourceId, key: series.key }}
      className="group flex min-w-0 flex-col gap-2 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Cover url={series.cover_url} title={series.title} className="transition-transform group-hover:scale-[1.02]" />
      <div className="min-w-0 px-0.5">
        <p className="line-clamp-2 text-sm leading-snug font-medium [overflow-wrap:anywhere]">{series.title}</p>
        {series.work ? (
          <p className="text-xs font-medium text-muted-foreground">
            {series.work.in_library ? "In your library" : "In Panelarr"}
          </p>
        ) : null}
      </div>
    </Link>
  );
}
