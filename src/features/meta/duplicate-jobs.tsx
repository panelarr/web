// SPDX-License-Identifier: GPL-3.0-or-later

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Loader2, Merge, Search } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { errorMessage, isApiError } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { META_JOBS, SERVER_JOBS } from "@/features/jobs/hosts";
import { type Job, paramsToSend } from "@/features/jobs/jobs";
import { CancelRunButton } from "@/features/jobs/run-job";
import { ProgressLine } from "@/features/jobs/run-status";
import { metaJobs, serverJobs } from "@/features/jobs/service";
import { JobsContext, POLL, useRun } from "@/features/jobs/use-jobs";
import { deliberatePress } from "@/lib/deliberate-press";

type Run = components["schemas"]["JobRun"];

const FIND = "duplicates";
const MERGE = "merge_duplicates";
const REFRESH = "works.refresh";
/** The server's job takes as many works as it's told to: more than any library follows. */
const EVERY_WORK = "1000000";
/** A merge older than this is left to the job's own daily schedule. */
const CATCH_UP_MS = 7 * 24 * 60 * 60 * 1000;

/** What the merge job leaves for a person: groups of pairs, except for changed entries (pairs). */
const SKIPPED: Record<string, string> = {
  dismissed: "Marked as different works before",
  rated_lower: "Another pair in the group doesn't qualify",
  related: "Related works (sequel, spin-off and the like)",
  conflicting_ids: "Different IDs at another site",
  same_provider: "From the same provider only",
  too_large: "Too many entries for one work",
  inactive: "An entry is no longer active",
  changed: "Entries changed since the model rated them",
};

/** A start that got no answer, and the job couldn't be asked either. */
class Unanswered extends Error {}

/** No answer, or a failure on the way: the service may have started the job all the same. */
const maybeStarted = (error: unknown) => isApiError(error) && (error.status === 0 || error.status >= 500);

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const entries = (n: number) => many(n, "entry", "entries");

const startsWith = (prefixes: string[]) => (query: { queryKey: readonly unknown[] }) =>
  prefixes.some((prefix) => String(query.queryKey[1]).startsWith(prefix));

/** Starting the metadata service's duplicates jobs from the Duplicates tab, and what they did. */
export function DuplicateJobs() {
  return (
    <JobsContext value={META_JOBS}>
      <Actions />
    </JobsContext>
  );
}

function Actions() {
  // Asked again on every visit: a merge goes on while the page is closed.
  const list = useQuery({
    queryKey: metaJobs.keys.list,
    queryFn: metaJobs.list,
    refetchOnMount: "always",
    refetchInterval: (query) => (query.state.data?.jobs.some((job) => job.running) ? POLL.listMs : false),
  });
  const find = list.data?.jobs.find((job) => job.id === FIND);
  const merge = list.data?.jobs.find((job) => job.id === MERGE);
  // A later look that fails keeps the last list: replacing it would close an open dialog.
  if (list.error && !list.data) {
    return <ErrorAlert error={list.error} title="Jobs not loaded" onRetry={() => void list.refetch()} />;
  }
  if (!find && !merge) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {find ? <FindDuplicates job={find} other={merge} /> : null}
      {merge ? <MergeRated job={merge} other={find} /> : null}
    </div>
  );
}

/**
 * The run of a job that this page follows: the one started here or found running, else (when
 * asked for) the job's last.
 */
function useFollowed(job: Job) {
  const queryClient = useQueryClient();
  const [followed, setFollowed] = useState<string | undefined>(job.current_run_id);
  useEffect(() => {
    if (job.current_run_id) setFollowed(job.current_run_id);
  }, [job.current_run_id]);
  const runId = followed ?? job.current_run_id ?? job.last_run?.id;
  const run = useRun(runId);
  const status = run.data?.summary.status;
  // The list still says it runs: ask again, so the buttons come back.
  const stale = !!status && status !== "running" && job.current_run_id === runId;
  useEffect(() => {
    if (stale) void queryClient.invalidateQueries({ queryKey: metaJobs.keys.list });
  }, [stale, queryClient]);
  const follow = (id: string) => {
    setFollowed(id);
    void queryClient.invalidateQueries({ queryKey: metaJobs.keys.list });
  };
  return { run: run.data, error: run.error, followed, follow };
}

/** The run a start that went unanswered made, if it did: one that wasn't there before, with what was sent. */
async function lookFor(jobId: string, params: Record<string, string>, known: (string | undefined)[]) {
  const found = (await metaJobs.list()).jobs.find((j) => j.id === jobId);
  const id = found?.current_run_id ?? found?.last_run?.id;
  if (!id || known.includes(id)) return undefined;
  const run = await metaJobs.run(id);
  return Object.entries(params).every(([name, value]) => run.params[name] === value) ? run.summary : undefined;
}

/**
 * Starts a job; when the service says one is running already, follows it and says which.
 * One request at a time: `once` holds off a second click before the page has drawn the first.
 */
function useStart(job: Job, other: Job | undefined, follow: (runId: string) => void) {
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const [sending, setSending] = useState(false);
  const mutation = useMutation({
    mutationFn: async ({ params, known }: { params: Record<string, string>; known: (string | undefined)[] }) => {
      try {
        return await metaJobs.start(job.id, params);
      } catch (error) {
        if (!maybeStarted(error)) throw error;
        const started = await lookFor(job.id, params, known).catch(() => {
          throw new Unanswered("No answer: it may have started. Look at the job's runs before trying again.");
        });
        if (started) return started;
        throw error;
      }
    },
    onSuccess: (started, { params }) => {
      // Shown as running at once, so nothing can be started again before the first answer about it.
      queryClient.setQueryData(
        metaJobs.keys.run(started.id),
        (old: Run | undefined) => old ?? { summary: started, params, notes: [] },
      );
      follow(started.id);
    },
    onError: async (error) => {
      void queryClient.invalidateQueries({ queryKey: metaJobs.keys.list });
      if (!isApiError(error, "already_running")) return;
      // The two duplicates jobs never run together: it may be the other one's run.
      const current = error.problem?.current_run_id;
      const running = current ? await metaJobs.run(current).catch(() => undefined) : undefined;
      const name = running?.summary.job_id === other?.id ? other?.name : job.name;
      if (current && running?.summary.job_id === job.id) follow(current);
      const then = current && running?.summary.job_id === job.id ? "" : " Try again when it's done.";
      toast.info(`"${name}" is already running.${then}`);
    },
  });
  const once = async (task: () => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    try {
      await task();
    } catch {
      // Shown from the mutation's or the caller's own state.
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };
  /** `before` is the job as last seen: its runs aren't the one being started. */
  const send = (params: Record<string, string>, before = job) =>
    mutation.mutateAsync({ params, known: [before.last_run?.id, before.current_run_id] });
  return { once, send, pending: sending, error: mutation.error, reset: mutation.reset };
}

function StartError({ error }: { error: unknown }) {
  return <ErrorAlert error={error} title={error instanceof Unanswered ? "No answer" : "Didn't start"} />;
}

function RunLink({ jobId, runId, children }: { jobId: string; runId: string; children: ReactNode }) {
  return (
    <Link {...META_JOBS.links.run(jobId, runId)} className="underline underline-offset-4">
      {children}
    </Link>
  );
}

function Panel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      aria-label={label}
      className="order-last grid min-w-0 basis-full gap-2 rounded-md border bg-card p-3 text-sm [overflow-wrap:anywhere]"
    >
      {children}
    </section>
  );
}

function Running({ job, run, title }: { job: Job; run: Run; title: string }) {
  return (
    <>
      <p className="flex items-center gap-2 font-medium">
        <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
        {title}
      </p>
      {run.progress ? <ProgressLine progress={run.progress} /> : null}
      <div className="flex flex-wrap items-center gap-3">
        {job.cancellable ? <CancelRunButton runId={run.summary.id} /> : null}
        <RunLink jobId={job.id} runId={run.summary.id}>
          View run
        </RunLink>
      </div>
    </>
  );
}

function FindDuplicates({ job, other }: { job: Job; other: Job | undefined }) {
  const queryClient = useQueryClient();
  const { run, followed, follow } = useFollowed(job);
  const [open, setOpen] = useState(false);
  const start = useStart(job, other, (id) => {
    setOpen(false);
    follow(id);
  });
  const limits = ["max_pairs", "max_tokens"].every((name) => job.params.some((p) => p.name === name));
  const status = run?.summary.status;
  const shown = run && (status === "running" || run.summary.id === followed) ? run : undefined;
  const seenRunning = useRef(new Set<string>());
  useEffect(() => {
    if (!shown) return;
    if (status === "running") seenRunning.current.add(shown.summary.id);
    else if (seenRunning.current.delete(shown.summary.id)) {
      void queryClient.invalidateQueries({ predicate: startsWith(["/system/meta/duplicates"]) });
    }
  }, [shown, status, queryClient]);
  const busy = other?.running;
  return (
    <>
      <Button
        variant="outline"
        disabled={job.running || busy || start.pending || !!job.disabled_reason}
        onClick={() => (limits ? setOpen(true) : void start.once(() => start.send({})))}
      >
        {start.pending ? <Loader2 className="animate-spin" aria-hidden /> : <Search aria-hidden />}
        Find duplicates
      </Button>
      {job.disabled_reason ? <p className="order-last basis-full text-sm">{job.disabled_reason}</p> : null}
      {start.error && !open && !isApiError(start.error, "already_running") ? (
        <p role="alert" className="order-last basis-full text-sm text-destructive">
          {errorMessage(start.error)}
        </p>
      ) : null}
      {shown ? (
        <Panel label="Finding duplicates">
          {shown.summary.status === "running" ? (
            <Running job={job} run={shown} title="Looking for duplicates…" />
          ) : (
            <p>
              Search {shown.summary.status}
              {shown.summary.message ? `: ${shown.summary.message}` : ""}.{" "}
              <RunLink jobId={job.id} runId={shown.summary.id}>
                View run
              </RunLink>
            </p>
          )}
        </Panel>
      ) : null}
      {limits ? (
        <FindDialog
          key={String(open)}
          job={job}
          open={open}
          onOpenChange={setOpen}
          pending={start.pending}
          error={isApiError(start.error, "already_running") ? undefined : start.error}
          onStart={(params) => void start.once(() => start.send(params))}
        />
      ) : null}
    </>
  );
}

/** How many pairs the decision model rates in this run; the token limit is raised to match. */
function FindDialog({
  job,
  open,
  onOpenChange,
  pending,
  error,
  onStart,
}: {
  job: Job;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: boolean;
  error: unknown;
  onStart: (params: Record<string, string>) => void;
}) {
  const id = useId();
  const usual = job.params.find((p) => p.name === "max_pairs")?.default ?? "200";
  const [pairs, setPairs] = useState(usual);
  const most = Math.max(5_000, Number(usual));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const tokens = String(Math.max(500_000, Number(pairs) * 1_000));
            // Left as it was, the service's own limits apply.
            onStart(pairs === usual ? {} : paramsToSend(job.params, { max_pairs: pairs, max_tokens: tokens }));
          }}
        >
          <DialogHeader>
            <DialogTitle>Find duplicates</DialogTitle>
            <DialogDescription>Looks for entries that may be the same work. It merges nothing.</DialogDescription>
          </DialogHeader>
          {error ? <StartError error={error} /> : null}
          <div className="grid gap-2">
            <Label htmlFor={id}>Pairs the model rates, at most</Label>
            <Input
              id={id}
              type="number"
              inputMode="numeric"
              min={1}
              max={most}
              step={1}
              required
              value={pairs}
              onChange={(e) => setPairs(e.target.value)}
              aria-describedby={`${id}-hint`}
            />
            <p id={`${id}-hint`} className="text-xs text-muted-foreground">
              Only with the decision model on. More pairs take longer and cost more.
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClickCapture={deliberatePress} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Search aria-hidden />}
              Start
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const merged = (run: Run) => run.summary.counts.merged ?? 0;
/** The values the service reads as false; anything else it wasn't given or can't read is a dry run. */
const FALSE = ["0", "f", "F", "FALSE", "false", "False"];
const isDryRun = (run: Run) => !FALSE.includes(run.params.dry_run ?? "true");

/** Whether either duplicates job has run since this check, so its number may no longer hold. */
function ranSince(check: Run, jobs: (Job | undefined)[]): boolean {
  const { id, started_at } = check.summary;
  return jobs.some(
    (job) =>
      (job?.running && job.current_run_id !== id) ||
      (job?.last_run && job.last_run.id !== id && Date.parse(job.last_run.started_at) >= Date.parse(started_at)),
  );
}

function MergeRated({ job, other }: { job: Job; other: Job | undefined }) {
  const queryClient = useQueryClient();
  const { run, error, followed, follow } = useFollowed(job);
  const [open, setOpen] = useState(false);
  const [percent, setPercent] = useState("95");
  const start = useStart(job, other, follow);
  const status = run?.summary.status;
  const runId = run?.summary.id;

  // A run found going: show the percentage it was started with.
  const running = status === "running" ? run?.params.min_same : undefined;
  useEffect(() => {
    if (running) setPercent(running);
  }, [running]);

  // After a merge the pairs and the catalogue are different.
  const unseen = useRef(new Set<string>());
  useEffect(() => {
    if (!run || isDryRun(run)) return;
    if (status === "running") unseen.current.add(run.summary.id);
    else if (unseen.current.delete(run.summary.id) || run.summary.id === followed) {
      void queryClient.invalidateQueries({ predicate: startsWith(["/system/meta/duplicates", "/catalog"]) });
    }
  }, [run, status, followed, queryClient]);

  // Kept apart from the run shown: a later check or another run mustn't lose the refresh.
  const toRefresh = useMergeToRefresh(job, run);
  const lookAgain = () => void toRefresh.refetch();
  const refresh = useWorksRefresh(toRefresh.data ?? undefined, toRefresh.error, lookAgain, runId);
  const real = run && !isDryRun(run) ? run : undefined;

  // Merging goes only on a check that nothing has happened since.
  const [dropped, setDropped] = useState<string>();
  const [lookError, setLookError] = useState<unknown>(null);
  const check = (value: number) =>
    followed && run && run.summary.id === followed && isDryRun(run) && Number(run.params.min_same) === value
      ? run
      : undefined;
  const checked = check(Number(percent));
  const outdated = !!checked && (dropped === checked.summary.id || ranSince(checked, [job, other]));
  const startCheck = () => {
    setLookError(null);
    void start.once(() => start.send({ min_same: String(Number(percent)), dry_run: "true" }));
  };
  const merge = (of: Run) =>
    void start.once(async () => {
      setLookError(null);
      // Asked anew: another admin or the schedule may have run a job this page hasn't heard of.
      let jobs: Job[];
      try {
        await queryClient.cancelQueries({ queryKey: metaJobs.keys.list });
        const list = await metaJobs.list();
        queryClient.setQueryData(metaJobs.keys.list, list);
        jobs = list.jobs;
      } catch (error) {
        setLookError(error);
        return;
      }
      const now = jobs.find((j) => j.id === MERGE);
      if (!now || ranSince(of, [now, jobs.find((j) => j.id === FIND)])) {
        setDropped(of.summary.id);
        return;
      }
      try {
        await start.send(
          { min_same: of.params.min_same ?? percent, dry_run: "false", expect_merged: String(merged(of)) },
          now,
        );
      } catch (error) {
        if (error instanceof Unanswered) setDropped(of.summary.id);
        throw error;
      }
    });
  return (
    <>
      <Button variant="outline" disabled={!!job.disabled_reason} onClick={() => setOpen(true)}>
        <Merge aria-hidden />
        Merge rated pairs…
      </Button>
      {job.disabled_reason ? <p className="order-last basis-full text-sm">{job.disabled_reason}</p> : null}
      {(run && status === "running") || real || refresh ? (
        <Panel label="Merging rated pairs">
          {run && status === "running" ? (
            <Running job={job} run={run} title={isDryRun(run) ? "Checking what would be merged…" : "Merging…"} />
          ) : real ? (
            <MergeResult
              job={job}
              run={real}
              onCheckAgain={() => {
                setOpen(true);
                startCheck();
              }}
              disabled={start.pending || !!job.running || !!other?.running}
            />
          ) : null}
          {refresh}
        </Panel>
      ) : null}
      <MergeDialog
        job={job}
        other={other}
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) start.reset();
        }}
        percent={percent}
        onPercent={setPercent}
        run={followed && run?.summary.id === followed ? run : undefined}
        runError={followed ? error : null}
        check={checked}
        outdated={outdated}
        starting={start.pending}
        startError={isApiError(start.error, "already_running") ? undefined : start.error}
        lookError={lookError}
        onCheck={startCheck}
        onMerge={merge}
        refresh={refresh}
      />
    </>
  );
}

function MergeDialog({
  job,
  other,
  open,
  onOpenChange,
  percent,
  onPercent,
  run,
  runError,
  check,
  outdated,
  starting,
  startError,
  lookError,
  onCheck,
  onMerge,
  refresh,
}: {
  job: Job;
  other: Job | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  percent: string;
  onPercent: (percent: string) => void;
  /** The run started or found here. */
  run: Run | undefined;
  runError: unknown;
  /** The check of the percentage in the field, if the run shown is one. */
  check: Run | undefined;
  outdated: boolean;
  starting: boolean;
  startError: unknown;
  /** The job list couldn't be loaded before a merge, so nothing was started. */
  lookError: unknown;
  onCheck: () => void;
  onMerge: (check: Run) => void;
  refresh: ReactNode;
}) {
  const id = useId();
  const value = Number(percent);
  const valid = Number.isInteger(value) && value >= 50 && value <= 100;
  const running = run?.summary.status === "running" || job.running;
  const busy = starting || running || !!other?.running;
  const count = !outdated && check?.summary.status === "succeeded" ? merged(check) : 0;
  // Without it the service can't be held to the number on the button.
  const mergeable = job.params.some((p) => p.name === "expect_merged");
  const real = run && !isDryRun(run) && run.summary.status !== "running" ? run : undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !busy) onCheck();
          }}
        >
          <DialogHeader>
            <DialogTitle>Merge rated pairs</DialogTitle>
            <DialogDescription>
              Merges the pairs the model rated as the same work. Merging can't be undone. Check first to see what would
              happen.
            </DialogDescription>
          </DialogHeader>
          {startError ? <StartError error={startError} /> : null}
          {lookError ? <ErrorAlert error={lookError} title="Not merged: couldn't look at the jobs first" /> : null}
          {runError ? <ErrorAlert error={runError} title="Run not loaded" /> : null}
          {other?.running ? (
            <p role="status" className="text-sm">
              "{other.name}" is running. Check or merge when it's done.{" "}
              {other.current_run_id ? (
                <RunLink jobId={other.id} runId={other.current_run_id}>
                  View run
                </RunLink>
              ) : null}
            </p>
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-2">
              <Label htmlFor={id}>At least X % sure</Label>
              <Input
                id={id}
                type="number"
                inputMode="numeric"
                min={50}
                max={100}
                step={1}
                required
                className="w-32"
                disabled={running || starting}
                value={percent}
                onChange={(e) => onPercent(e.target.value)}
              />
            </div>
            <Button type="submit" variant="outline" disabled={!valid || busy}>
              Check
            </Button>
          </div>
          {run?.summary.status === "running" ? (
            <div className="grid gap-2 rounded-md border p-3 text-sm">
              <Running job={job} run={run} title={isDryRun(run) ? "Checking…" : "Merging…"} />
              {isDryRun(run) ? null : <p>The merge goes on if you close this.</p>}
            </div>
          ) : outdated ? (
            <p role="status" className="rounded-md border p-3 text-sm">
              The duplicates jobs have run since that check, or may have. Check again.
            </p>
          ) : check ? (
            <CheckResult job={job} run={check} />
          ) : real ? (
            <div className="grid gap-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
              <MergeResult job={job} run={real} onCheckAgain={onCheck} disabled={!valid || busy} />
            </div>
          ) : null}
          {refresh ? <div className="text-sm [overflow-wrap:anywhere]">{refresh}</div> : null}
          {mergeable ? null : (
            <p className="text-sm">
              This metadata service can check, but can't merge only what was checked. Update it to merge from here.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            {mergeable ? (
              <Button
                type="button"
                variant="destructive"
                disabled={busy || count === 0}
                onClickCapture={deliberatePress}
                onClick={() => check && onMerge(check)}
              >
                <Merge aria-hidden />
                {count > 0 ? `Merge ${entries(count)}` : "Merge entries"}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What a run left for a person, by reason; reasons this app doesn't know are shown by name. */
function Skipped({ run }: { run: Run }) {
  const rows = Object.entries(run.summary.counts).filter(([name, n]) => name.startsWith("skipped_") && n > 0);
  const failed = run.summary.counts.failed ?? 0;
  return (
    <>
      {rows.length > 0 ? (
        <div>
          <p className="text-muted-foreground">Left for you to review:</p>
          <ul className="list-disc pl-5">
            {rows.map(([name, n]) => {
              const reason = name.slice("skipped_".length);
              const words = reason.replaceAll("_", " ");
              return (
                <li key={name}>
                  {SKIPPED[reason] ?? words.charAt(0).toUpperCase() + words.slice(1)}:{" "}
                  {SKIPPED[reason] ? many(n, reason === "changed" ? "pair" : "group") : n}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {failed > 0 ? <p className="text-destructive">{many(failed, "group")} couldn't be merged.</p> : null}
    </>
  );
}

function CheckResult({ job, run }: { job: Job; run: Run }) {
  const { status, message, counts } = run.summary;
  const n = merged(run);
  return (
    <div role="status" className="grid gap-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
      {status === "succeeded" ? (
        <>
          <p className="font-medium">
            {n > 0
              ? `${entries(n)} would be merged into ${many(counts.merged_groups ?? 0, "other")}.`
              : `Nothing to merge at ${run.params.min_same}% or more.`}
          </p>
          <Skipped run={run} />
        </>
      ) : (
        <p className="font-medium">
          {status === "cancelled" ? "Check cancelled." : `The check didn't finish: ${message || status}`}
        </p>
      )}
      <p>
        <RunLink jobId={job.id} runId={run.summary.id}>
          View run
        </RunLink>
      </p>
    </div>
  );
}

function MergeResult({
  job,
  run,
  onCheckAgain,
  disabled,
}: {
  job: Job;
  run: Run;
  onCheckAgain: () => void;
  disabled: boolean;
}) {
  const { status, message } = run.summary;
  const n = merged(run);
  const done = n > 0 ? entries(n) : "nothing";
  return (
    <>
      <p role="status" className="font-medium">
        {status === "succeeded"
          ? `Merged ${done}.`
          : status === "cancelled"
            ? `Merge cancelled. Merged before that: ${done}.`
            : `Merge ${status}${message ? `: ${message}` : ""}. Merged before that: ${done}.`}
      </p>
      <Skipped run={run} />
      {status === "failed" ? (
        <Button
          type="button"
          variant="outline"
          className="justify-self-start"
          disabled={disabled}
          onClick={onCheckAgain}
        >
          Check again
        </Button>
      ) : null}
      <p>
        <RunLink jobId={job.id} runId={run.summary.id}>
          View run
        </RunLink>
      </p>
    </>
  );
}

/**
 * The newest real merge that merged something and is recent enough to follow up, however many
 * runs came after it. Read from the service, so it holds over a reload and on another device.
 */
function useMergeToRefresh(job: Job, run: Run | undefined) {
  const over = run && run.summary.status !== "running" ? run.summary.id : "";
  return useQuery({
    queryKey: [...metaJobs.keys.runs(MERGE), "to-refresh", job.last_run?.id ?? "", over],
    queryFn: async () => {
      const { runs } = await metaJobs.runs(MERGE, { page_size: 100 });
      for (const { id, status, counts, finished_at } of runs) {
        if (status === "running" || !counts.merged || !finished_at) continue;
        if (Date.now() - Date.parse(finished_at) >= CATCH_UP_MS) break;
        // Only the run itself says whether it was a check.
        const found = await metaJobs.run(id);
        if (!isDryRun(found)) return found;
      }
      return null;
    },
    refetchOnMount: "always",
    placeholderData: keepPreviousData,
  });
}

/**
 * Library works still point at entries a merge retired: the server's own job moves them. It's
 * started once a merge that merged something ends, also when the page was closed meanwhile.
 */
function useWorksRefresh(
  merge: Run | undefined,
  lookError: unknown,
  lookAgain: () => void,
  shownRunId: string | undefined,
): ReactNode {
  const queryClient = useQueryClient();
  const finished = merge?.summary.finished_at;
  const due = !!merge;
  const runs = useQuery({
    queryKey: [...serverJobs.keys.runs(REFRESH), "after-merge"],
    queryFn: () => serverJobs.runs(REFRESH, { page_size: 25 }),
    enabled: due,
    refetchOnMount: "always",
    refetchInterval: (query) => (query.state.data?.runs.some((r) => r.status === "running") ? POLL.listMs : false),
  });
  const start = useMutation({
    mutationFn: (_mergeId: string) => serverJobs.start(REFRESH, { limit: EVERY_WORK }),
    onSettled: () => queryClient.invalidateQueries({ predicate: (q) => serverJobs.keys.owns(q.queryKey) }),
  });
  // Started by hand after the merge ended (the schedule's own runs take only some works).
  const after = runs.data?.runs.find(
    (r) => r.trigger === "manual" && r.status !== "cancelled" && Date.parse(r.started_at) >= Date.parse(finished ?? ""),
  );
  const mine = start.variables === merge?.summary.id ? start.data : undefined;
  const shown = after ?? runs.data?.runs.find((r) => r.id === mine?.id) ?? mine;
  const blockedBy = isApiError(start.error, "already_running") ? start.error.problem?.current_run_id : undefined;
  const unblocked = runs.data?.runs.some((r) => r.id === blockedBy && r.status !== "running");

  const asked = useRef<string>(undefined);
  const mergeId = merge?.summary.id;
  const { mutate } = start;
  const wanted = due && runs.isFetchedAfterMount && !!runs.data && !after;
  useEffect(() => {
    if (!wanted || !mergeId) return;
    // Once per merge; again only when a run that was in the way has ended.
    const key = unblocked ? `${mergeId} after ${blockedBy}` : mergeId;
    if (asked.current === key || asked.current?.startsWith(`${key} `)) return;
    asked.current = key;
    mutate(mergeId);
  }, [wanted, mergeId, unblocked, blockedBy, mutate]);

  const succeeded = shown?.status === "succeeded" ? shown.id : undefined;
  useEffect(() => {
    if (succeeded) void queryClient.invalidateQueries({ predicate: startsWith(["/works", "/library"]) });
  }, [succeeded, queryClient]);

  if (lookError) {
    return (
      <ErrorAlert
        error={lookError}
        title="Couldn't look for a merge whose library works still need moving"
        onRetry={lookAgain}
      />
    );
  }
  // Once done, it's only worth saying next to the merge it followed.
  if (!due || (shown?.status === "succeeded" && merge?.summary.id !== shownRunId)) return null;
  const link = (runId: string | undefined, text: string) => (
    <Link
      {...(runId ? SERVER_JOBS.links.run(REFRESH, runId) : SERVER_JOBS.links.job(REFRESH))}
      className="underline underline-offset-4"
    >
      {text}
    </Link>
  );
  if (shown) {
    const conflicts = shown.counts.merged_entries ?? 0;
    return (
      <p>
        {shown.status === "running"
          ? "Moving library works to the kept entries…"
          : shown.status === "succeeded"
            ? "Library works were refreshed from the kept entries."
            : "Library works weren't all moved to the kept entries."}{" "}
        {conflicts > 0 ? `${many(conflicts, "work")} now share an entry with another work. ` : ""}
        {link(shown.id, "View refresh")}
      </p>
    );
  }
  const problem = start.error ?? runs.error;
  if (!problem) return <p>Moving library works to the kept entries…</p>;
  return (
    <p role="alert" className="text-destructive">
      Couldn't start refreshing library works: {errorMessage(problem)} {link(blockedBy, "Open the job")}
    </p>
  );
}
