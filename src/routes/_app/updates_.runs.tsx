// SPDX-License-Identifier: GPL-3.0-or-later

import { useInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, History, Loader2 } from "lucide-react";
import { api } from "@/api/client";
import { useMe } from "@/auth/session";
import { EmptyState, ErrorAlert, Loading, PageHeader } from "@/components/states";
import { Button } from "@/components/ui/button";
import { countsText, RUN_STATE, runTitle, type UpdateKind } from "@/features/updates/runs";
import { useStartUpdate } from "@/features/updates/use-run";
import { formatDateTime, formatRelative } from "@/lib/format";

export const Route = createFileRoute("/_app/updates_/runs")({
  component: RunsPage,
});

/** Updates going on and earlier ones: your own, and for admins those for everyone. */
function RunsPage() {
  const isAdmin = useMe().user.role === "admin";
  const runs = useInfiniteQuery({
    // A key of its own: events say when to read it again.
    queryKey: ["update-runs"],
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET("/updates/runs", {
        params: { query: { page_size: 30, ...(pageParam ? { page_token: pageParam } : {}) } },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_page_token || undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.runs.some((r) => r.state === "running")) ? 5_000 : false,
  });
  const list = runs.data?.pages.flatMap((page) => page.runs) ?? [];
  return (
    <>
      <Link to="/updates" className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground">
        <ArrowLeft className="size-4" aria-hidden />
        Updates
      </Link>
      <PageHeader title="Running and past updates" description="Updates are kept for 30 days." />
      {isAdmin ? <EveryoneActions /> : null}
      {runs.error ? <ErrorAlert error={runs.error} onRetry={() => void runs.refetch()} /> : null}
      {runs.isPending ? <Loading /> : null}
      {runs.data && list.length === 0 ? (
        <EmptyState icon={<History />} title="No updates yet">
          Start one on the Updates page.
        </EmptyState>
      ) : null}
      {list.length > 0 ? (
        <ul className="divide-y rounded-xl border bg-card">
          {list.map((run) => (
            <li key={run.id}>
              <Link
                to="/updates/runs/$runId"
                params={{ runId: run.id }}
                className="grid gap-0.5 rounded-xl px-4 py-3 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex flex-wrap items-center justify-between gap-x-2">
                  <span className="font-medium">{runTitle(run)}</span>
                  <span className="text-sm text-muted-foreground">{RUN_STATE[run.state]}</span>
                </span>
                <span className="text-xs text-muted-foreground" title={formatDateTime(run.started_at)}>
                  Started {formatRelative(run.started_at)}
                  {run.trigger === "schedule" ? " on schedule" : run.started_by ? ` by ${run.started_by}` : ""}
                </span>
                <span className="text-sm">{countsText(run)}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {runs.hasNextPage ? (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" disabled={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>
            {runs.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Older updates
          </Button>
        </div>
      ) : null}
    </>
  );
}

function EveryoneActions() {
  const navigate = Route.useNavigate();
  const start = useStartUpdate(true, (runId) => {
    if (runId) void navigate({ to: "/updates/runs/$runId", params: { runId } });
  });
  const go = (kind: UpdateKind) => {
    if (!start.isPending) start.mutate(kind);
  };
  return (
    <section aria-labelledby="everyone" className="mb-6 grid gap-2">
      <h2 id="everyone" className="text-lg font-semibold">
        For everyone
      </h2>
      <p className="text-sm text-muted-foreground">
        Check every person's library now, instead of waiting for the schedule.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" aria-disabled={start.isPending} onClick={() => go("reading")}>
          Update what's being read
        </Button>
        <Button variant="outline" aria-disabled={start.isPending} onClick={() => go("full")}>
          Update everything for everyone
        </Button>
        <Link to="/admin/schedule" className="text-sm underline underline-offset-4">
          Schedule and conditions
        </Link>
      </div>
    </section>
  );
}
