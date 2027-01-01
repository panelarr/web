// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";
import { isApiError } from "@/api/errors";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { countsText, percent, RUN_STATE, runTitle, shortCountsText, type UpdateRun } from "./runs";
import { staleReason, useCancelRun, useRun } from "./use-run";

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
  compact,
  heading = true,
}: {
  run: UpdateRun;
  /** Why what is shown may be out of date; see staleReason. */
  stale?: string | undefined;
  /** The short form, above the feed: it links to the run's page, which says the rest. */
  compact?: boolean;
  heading?: boolean;
}) {
  const id = useId();
  const cancel = useCancelRun(run.id);
  const running = run.state === "running";
  const section = useRef<HTMLElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  // The button goes away once the run has ended: a keyboard that is on it goes on to the link
  // to the run, or to the progress itself, instead of falling back to the top of the page.
  const keepFocus = useCallback((button: HTMLButtonElement | null) => {
    return () => {
      if (button && document.activeElement === button) (link.current ?? section.current)?.focus();
    };
  }, []);
  return (
    <section
      ref={section}
      tabIndex={-1}
      {...(heading ? { "aria-labelledby": id } : { "aria-label": "Progress" })}
      className={cn("grid gap-2 rounded-xl border bg-card", compact ? "p-3" : "p-4")}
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
      <p className="text-sm tabular-nums">{compact ? shortCountsText(run) : countsText(run)}</p>
      <Announce run={run} />
      {run.paused && running ? (
        <p className="text-sm text-warning">Chapter checks are paused by an admin, so this update stands still.</p>
      ) : null}
      {stale && running ? (
        <p role="alert" className="text-sm text-warning">
          {stale}, so this may be out of date.
        </p>
      ) : null}
      {cancel.isPaused && running ? (
        <p role="alert" className="text-sm text-warning">
          Cancel hasn't been sent: you're offline. It is sent once you're back.
        </p>
      ) : null}
      {run.counts.waiting > 0 && !compact ? (
        <p className="text-sm text-muted-foreground">
          Waiting series haven't failed: their source keeps failing, or their turn hasn't come. They are checked later.
        </p>
      ) : null}
      {compact || running ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {running ? (
            <Button
              ref={keepFocus}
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
          {compact ? (
            <Link
              ref={link}
              to="/updates/runs/$runId"
              params={{ runId: run.id }}
              className="text-sm underline underline-offset-4"
            >
              See every series<span className="sr-only">: {runTitle(run)}</span>
            </Link>
          ) : null}
          {running ? (
            <p id={`${id}-cancel`} className={compact ? "sr-only" : "text-xs text-muted-foreground"}>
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
  // Gone, or no longer this person's to see: nothing to show or cancel.
  if (isApiError(run.error) && run.error.status === 404) return null;
  if (!run.data) return run.error ? <ErrorAlert error={run.error} onRetry={() => void run.refetch()} /> : null;
  return <RunProgress run={run.data} stale={staleReason(run)} compact />;
}
