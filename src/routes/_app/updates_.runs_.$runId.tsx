// SPDX-License-Identifier: GPL-3.0-or-later

import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { isApiError } from "@/api/errors";
import { EmptyState, ErrorAlert, Loading, PageHeader } from "@/components/states";
import { Button } from "@/components/ui/button";
import { RunProgress } from "@/features/updates/run-card";
import { RunItems } from "@/features/updates/run-items";
import { type RunSearch, runSearch } from "@/features/updates/run-search";
import { conditionsText, ITEM_STATE, ITEM_STATES, plural, runTitle, type UpdateRun } from "@/features/updates/runs";
import { staleReason, useRun } from "@/features/updates/use-run";
import { formatDateTime, formatNumber } from "@/lib/format";

export const Route = createFileRoute("/_app/updates_/runs_/$runId")({
  validateSearch: runSearch,
  component: RunPage,
});

function started(run: UpdateRun): string {
  const by = run.trigger === "schedule" ? " on schedule" : run.started_by ? ` by ${run.started_by}` : "";
  const finished = run.finished_at ? ` Ended ${formatDateTime(run.finished_at)}.` : "";
  return `Started ${formatDateTime(run.started_at)}${by}.${finished}`;
}

function RunPage() {
  const { runId } = Route.useParams();
  const run = useRun(runId);
  const back = (
    <Link to="/updates/runs" className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground">
      <ArrowLeft className="size-4" aria-hidden />
      Running and past updates
    </Link>
  );
  if (isApiError(run.error) && run.error.status === 404) {
    return (
      <>
        {back}
        <EmptyState title="This update isn't here">
          Updates are kept for 30 days, and people see only their own.
        </EmptyState>
      </>
    );
  }
  return (
    <>
      {back}
      {run.data && run.data.id === runId ? (
        <Run run={run.data} stale={staleReason(run)} />
      ) : run.error ? (
        <ErrorAlert error={run.error} onRetry={() => void run.refetch()} />
      ) : (
        <Loading />
      )}
    </>
  );
}

function Run({ run, stale }: { run: UpdateRun; stale: string | undefined }) {
  const { state } = Route.useSearch();
  const navigate = Route.useNavigate();
  const show = (next: RunSearch) => void navigate({ search: next, replace: true });
  const { counts } = run;
  const chips = ITEM_STATES.filter((s) => counts[s] > 0 || s === state);
  return (
    <>
      <PageHeader title={runTitle(run)} description={started(run)} />
      <div className="mb-6 grid gap-3">
        <RunProgress run={run} stale={stale} heading={false} />
        {run.kind === "reading" && run.conditions ? (
          <p className="text-sm text-muted-foreground">
            What it checks:{" "}
            {conditionsText(run.conditions, run.everyone ? "anyone" : "you").replace(/^./, (c) => c.toLowerCase())}
          </p>
        ) : null}
        {counts.failed > 0 && state !== "failed" ? (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-destructive">{plural(counts.failed, "series", "series")} couldn't be checked.</span>
            <Button variant="outline" size="sm" onClick={() => show({ state: "failed" })}>
              Show failures
            </Button>
          </p>
        ) : null}
      </div>
      {counts.total > 0 ? (
        <>
          <h2 className="mb-2 text-lg font-semibold">Series</h2>
          <fieldset className="mb-2 flex flex-wrap gap-2">
            <legend className="sr-only">Show</legend>
            {[undefined, ...chips].map((s) => (
              <Button
                key={s ?? "all"}
                size="sm"
                variant={state === s ? "default" : "outline"}
                aria-pressed={state === s}
                onClick={() => show(s ? { state: s } : {})}
              >
                {s ? ITEM_STATE[s] : "All"}
                <span className="tabular-nums">{formatNumber(s ? counts[s] : counts.total)}</span>
              </Button>
            ))}
          </fieldset>
          <RunItems key={state ?? "all"} run={run} state={state} />
        </>
      ) : null}
    </>
  );
}
