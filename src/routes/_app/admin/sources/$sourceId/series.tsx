// SPDX-License-Identifier: GPL-3.0-or-later

import { createFileRoute, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { $api } from "@/api/client";
import { isApiError } from "@/api/errors";
import { EmptyState, ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { AddFromSource } from "@/features/sources/add-from-source";
import { SourceChapters, SourceSeriesView } from "@/features/sources/series-view";

export const Route = createFileRoute("/_app/admin/sources/$sourceId/series")({
  validateSearch: (search: Record<string, unknown>): { key: string } => ({
    key: typeof search.key === "string" ? search.key : "",
  }),
  component: SeriesPage,
});

function SeriesPage() {
  const { sourceId } = Route.useParams();
  const { key } = Route.useSearch();
  const router = useRouter();
  const init = { params: { path: { source_id: sourceId }, query: { key } } };
  const series = $api.useQuery("get", "/sources/{source_id}/series", init, { enabled: !!key });
  const chapters = $api.useQuery("get", "/sources/{source_id}/chapters", init, { enabled: !!key });
  // For the source's name, when adding says it is busy.
  const sources = $api.useQuery("get", "/sources", { params: { query: { all: true } } });
  const sourceName = sources.data?.sources.find((s) => s.id === sourceId)?.name ?? "The source";

  return (
    <>
      <Button variant="ghost" size="sm" className="-ml-2 mb-2" onClick={() => router.history.back()}>
        <ArrowLeft aria-hidden />
        Back
      </Button>
      {isApiError(series.error, "not_found") || !key ? (
        <EmptyState title="Series not found" />
      ) : series.error ? (
        <ErrorAlert error={series.error} onRetry={() => void series.refetch()} />
      ) : null}
      {series.isPending && key ? <Loading /> : null}
      {series.data ? (
        <SourceSeriesView
          series={series.data}
          actions={
            <>
              <AddFromSource
                key={`${sourceId} ${key}`}
                sourceId={sourceId}
                sourceName={sourceName}
                seriesKey={key}
                title={series.data.title}
              />
              {series.data.url ? (
                <Button variant="ghost" asChild>
                  <a href={series.data.url} target="_blank" rel="noopener noreferrer nofollow">
                    <ExternalLink aria-hidden />
                    Open on the site
                  </a>
                </Button>
              ) : null}
            </>
          }
        >
          <SourceChapters
            chapters={chapters.data?.chapters}
            error={chapters.error}
            onRetry={() => void chapters.refetch()}
          />
        </SourceSeriesView>
      ) : null}
    </>
  );
}
