// SPDX-License-Identifier: GPL-3.0-or-later

import { type ReactNode, useState } from "react";
import type { components } from "@/api/schema.gen";
import { ErrorAlert, Loading } from "@/components/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Cover } from "@/features/catalog/cover";
import { formatDate } from "@/lib/format";

type Series = components["schemas"]["SourceSeries"];
type Chapter = components["schemas"]["SourceChapter"];

const SHOWN_CHAPTERS = 30;

/** The sources' words for a status, in the ones a work's page uses. */
const SOURCE_STATUS: Record<string, string> = {
  ongoing: "Releasing",
  completed: "Completed",
  licensed: "Licensed",
  publishing_finished: "Publishing finished",
  cancelled: "Cancelled",
  on_hiatus: "On hiatus",
};

/** A series as its source describes it: all of it is the source's text, shown as text only. */
export function SourceSeriesView({
  series,
  from,
  actions,
  children,
}: {
  series: Series;
  /** Where it is from, under the title. */
  from?: ReactNode;
  actions: ReactNode;
  /** The chapters. */
  children: ReactNode;
}) {
  const people = [...new Set([...series.authors, ...series.artists])].join(", ");
  return (
    <article className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
      <div className="mx-auto w-44 sm:w-52 md:mx-0 md:w-full">
        <Cover url={series.cover_url} title={series.title} eager className="shadow-md" />
      </div>
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{series.title}</h1>
        {series.alt_titles.length > 0 ? (
          <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{series.alt_titles.join(" · ")}</p>
        ) : null}
        {from ? <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{from}</p> : null}
        <p className="mt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {[people, SOURCE_STATUS[series.status ?? ""]].filter(Boolean).join(" · ")}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">{actions}</div>
        {series.genres.length > 0 ? (
          <ul className="mt-4 flex flex-wrap gap-1.5" aria-label="Genres">
            {series.genres.map((genre) => (
              <li key={genre} className="max-w-full">
                <Badge variant="secondary" className="max-w-full">
                  <span className="truncate">{genre}</span>
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
        {series.description ? (
          <p className="mt-4 max-w-prose text-sm leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">
            {series.description}
          </p>
        ) : null}
        {children}
      </div>
    </article>
  );
}

export function SourceChapters({
  chapters,
  error,
  onRetry,
}: {
  /** Undefined while loading (and after an error). */
  chapters: Chapter[] | undefined;
  error?: unknown;
  onRetry?: () => void;
}) {
  const [all, setAll] = useState(false);
  return (
    <section aria-labelledby="chapters" className="mt-6">
      <h2 id="chapters" className="mb-2 text-lg font-semibold">
        Chapters{chapters ? ` (${chapters.length})` : ""}
      </h2>
      {error && onRetry ? <ErrorAlert error={error} onRetry={onRetry} /> : null}
      {!chapters && !error ? <Loading /> : null}
      {chapters?.length === 0 ? <p className="text-sm text-muted-foreground">The source lists none yet.</p> : null}
      {chapters && chapters.length > 0 ? (
        <ul className="divide-y rounded-lg border">
          {(all ? chapters : chapters.slice(0, SHOWN_CHAPTERS)).map((chapter) => (
            <li key={chapter.key} className="flex flex-wrap items-baseline gap-x-3 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{chapter.name}</span>
              <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {[chapter.scanlator, chapter.uploaded_at ? formatDate(chapter.uploaded_at) : undefined]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {chapters && chapters.length > SHOWN_CHAPTERS && !all ? (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(true)}>
          Show all {chapters.length}
        </Button>
      ) : null}
    </section>
  );
}
