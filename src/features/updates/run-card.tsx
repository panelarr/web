// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useId, useState } from "react";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { countsText, percent, RUN_STATE, runTitle, type UpdateRun } from "./runs";
import { useCancelRun, useRun } from "./use-run";

/**
 * What a screen reader is told: a change of state, and each quarter of the way. The counts on
 * screen change far more often than anyone wants to hear them.
 */
function Announce({ run }: { run: UpdateRun }) {
  const step = Math.floor(percent(run) / 25) * 25;
  const message =
    run.state === "running"
      ? `${runTitle(run)}: ${step === 0 ? "running" : `${step}% done`}.`
      : `${runTitle(run)}: ${RUN_STATE[run.state].toLowerCase()}. ${countsText(run)}`;
  // Silent about a run that had ended when the page opened.
  const [first] = useState(run.state === "running" ? "" : message);
  return (
    <p role="status" className="sr-only">
      {message === first ? "" : message}
    </p>
  );
}

/** A run's progress, with Cancel while it goes on. */
export function RunProgress({
  run,
  stale,
  link,
  heading = true,
}: {
  run: UpdateRun;
  /** The server didn't answer the last time: what is shown may be out of date. */
  stale?: boolean;
  /** Links to the run's page. */
  link?: boolean;
  heading?: boolean;
}) {
  const id = useId();
  const cancel = useCancelRun(run.id);
  const running = run.state === "running";
  return (
    <section
      {...(heading ? { "aria-labelledby": id } : { "aria-label": "Progress" })}
      className="grid gap-2 rounded-xl border bg-card p-4"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {running && !stale && !run.paused ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
        {heading ? (
          <h2 id={id} className="mr-auto font-medium">
            {runTitle(run)}
          </h2>
        ) : null}
        <span className="text-sm font-medium text-muted-foreground">{RUN_STATE[run.state]}</span>
      </div>
      {run.state === "skipped" ? null : (
        <Progress
          value={percent(run)}
          aria-label={`${runTitle(run)}: progress`}
          aria-valuenow={percent(run)}
          aria-valuetext={countsText(run)}
        />
      )}
      <p className="text-sm tabular-nums">{countsText(run)}</p>
      <Announce run={run} />
      {run.paused && running ? (
        <p className="text-sm text-warning">Chapter checks are paused by an admin, so this update stands still.</p>
      ) : null}
      {stale && running ? (
        <p role="alert" className="text-sm text-warning">
          Can't reach the server, so this may be out of date.
        </p>
      ) : null}
      {run.counts.waiting > 0 ? (
        <p className="text-sm text-muted-foreground">
          Waiting series haven't failed: their source keeps failing, or their turn hasn't come. They are checked later.
        </p>
      ) : null}
      {link || running ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {running ? (
            <Button
              variant="outline"
              size="sm"
              aria-describedby={`${id}-cancel`}
              aria-disabled={cancel.isPending}
              onClick={() => {
                if (!cancel.isPending) cancel.mutate({ params: { path: { run_id: run.id } } });
              }}
            >
              Cancel update
            </Button>
          ) : null}
          {link ? (
            <Link to="/updates/runs/$runId" params={{ runId: run.id }} className="text-sm underline underline-offset-4">
              See every series<span className="sr-only">: {runTitle(run)}</span>
            </Link>
          ) : null}
          {running ? (
            <p id={`${id}-cancel`} className="text-xs text-muted-foreground">
              Checks already running will finish.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** The progress of a run named by the status. */
export function RunCard({ id, initial }: { id: string; initial?: UpdateRun | undefined }) {
  const run = useRun(id, initial);
  if (!run.data) return run.error ? <ErrorAlert error={run.error} onRetry={() => void run.refetch()} /> : null;
  return <RunProgress run={run.data} stale={run.isError} link />;
}
