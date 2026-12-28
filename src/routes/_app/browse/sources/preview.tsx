// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useRouter } from "@tanstack/react-router";
import { ArrowLeft, BookOpen, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { errorMessage, isApiError } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { EmptyState, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { LIBRARY_INDEX_KEY } from "@/features/catalog/library-index";
import { AddFromSource } from "@/features/sources/add-from-source";
import { markAdded, useSearchSources, useSourceSeries } from "@/features/sources/search";
import { SourceChapters, SourceSeriesView } from "@/features/sources/series-view";
import { SourceError } from "@/features/sources/source-error";

export const Route = createFileRoute("/_app/browse/sources/preview")({
  validateSearch: (search: Record<string, unknown>): { source: string; key: string } => ({
    source: typeof search.source === "string" ? search.source : "",
    key: typeof search.key === "string" ? search.key : "",
  }),
  beforeLoad: ({ context }) => {
    const { user } = context.me;
    if (user.role !== "admin" && !user.grants.may_add) throw redirect({ to: "/browse", replace: true });
  },
  component: PreviewPage,
});

function PreviewPage() {
  const { source, key } = Route.useSearch();
  const router = useRouter();
  const back = () =>
    router.history.canGoBack() ? router.history.back() : void router.navigate({ to: "/browse/sources" });
  return (
    <>
      <Button variant="ghost" size="sm" className="-ml-2 mb-2" onClick={back}>
        <ArrowLeft aria-hidden />
        Back
      </Button>
      {source && key ? <Preview sourceId={source} seriesKey={key} /> : <NotFound />}
    </>
  );
}

function NotFound() {
  return (
    <EmptyState title="Series not found">
      The source doesn't have it, or you can't search that source.{" "}
      <Link to="/browse/sources" className="underline underline-offset-4">
        Search your sources
      </Link>
    </EmptyState>
  );
}

function Preview({ sourceId, seriesKey }: { sourceId: string; seriesKey: string }) {
  const read = useSourceSeries(sourceId, seriesKey);
  const sources = useSearchSources();
  const name = sources.data?.sources.find((s) => s.id === sourceId)?.name ?? "The source";
  if (isApiError(read.error, "not_found")) return <NotFound />;
  if (read.error && !read.data) {
    return (
      <SourceError error={read.error} at={read.errorUpdatedAt} source={name} onRetry={() => void read.refetch()} />
    );
  }
  if (!read.data) return <Loading label={`Asking ${name}…`} />;
  const { series, chapters } = read.data;
  return (
    <SourceSeriesView
      series={series}
      from={name}
      actions={
        series.work ? (
          <KnownWork sourceId={sourceId} seriesKey={seriesKey} work={series.work} />
        ) : (
          <AddFromSource
            key={`${sourceId} ${seriesKey}`}
            sourceId={sourceId}
            sourceName={name}
            seriesKey={seriesKey}
            title={series.title}
          />
        )
      }
    >
      <SourceChapters chapters={chapters} />
    </SourceSeriesView>
  );
}

/** A series that is a work here already: open it, after adding it when it isn't in the library. */
function KnownWork({
  sourceId,
  seriesKey,
  work,
}: {
  sourceId: string;
  seriesKey: string;
  work: components["schemas"]["SeriesWorkRef"];
}) {
  const queryClient = useQueryClient();
  const add = $api.useMutation("put", "/library/{work_id}", {
    onSuccess: (entry) => {
      markAdded(queryClient, sourceId, seriesKey, entry.work.id);
      void queryClient.invalidateQueries({ queryKey: LIBRARY_INDEX_KEY });
      toast.success(`Added ${entry.work.title}.`);
    },
    onError: (error) => toast.error(`Not added: ${errorMessage(error)}`),
  });
  return (
    <>
      <p className="w-full text-sm font-medium" role="status">
        {work.in_library ? "In your library" : "In Panelarr, not in your library"}
      </p>
      {work.in_library ? null : (
        <Button disabled={add.isPending} onClick={() => add.mutate({ params: { path: { work_id: work.work_id } } })}>
          {add.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
          Add to library
        </Button>
      )}
      <Button variant={work.in_library ? "default" : "outline"} asChild>
        <Link to="/works/$workId" params={{ workId: work.work_id }}>
          <BookOpen aria-hidden />
          Open
        </Link>
      </Button>
    </>
  );
}
