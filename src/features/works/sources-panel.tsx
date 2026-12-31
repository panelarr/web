// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Hourglass, Link2, Loader2, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { errorMessage } from "@/api/errors";
import { refreshPageLists } from "@/api/page-lists";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { formValues, TextField } from "@/components/form";
import { escapeClearsSearchFirst, SearchInput } from "@/components/search-input";
import { SourceIcon } from "@/components/source-icon";
import { EmptyState, ErrorAlert } from "@/components/states";
import { Badge } from "@/components/ui/badge";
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
import { HealthBadge } from "@/features/admin/health-badge";
import { Cover } from "@/features/catalog/cover";
import { type QueueRest, restText } from "@/features/jobs/resting";
import { cn } from "@/lib/utils";

type Work = components["schemas"]["Work"];
type SourceState = components["schemas"]["WorkSourceState"];
type Series = components["schemas"]["MatchSeries"];

const STATUS: Record<SourceState["status"], { label: string; className: string }> = {
  unchecked: { label: "Not searched yet", className: "text-muted-foreground" },
  pending: { label: "Searching…", className: "text-info" },
  matched: { label: "Matched", className: "text-success" },
  candidates: { label: "Needs a decision", className: "text-warning" },
  no_match: { label: "Not found", className: "text-muted-foreground" },
  failed: { label: "Search failed", className: "text-destructive" },
};

/** How long a search may show as running before the spinner gives way to "Still waiting". */
const STILL_WAITING_MS = 60_000;

/**
 * True once a search has been pending for a while. A search whose source rests stays pending for
 * as long as the rest lasts, and only admins are told about rests. `asked` counts the presses of
 * "Search again": each starts the wait anew, so the row shows that something happens.
 */
function useStillWaiting(pending: boolean, asked: number): boolean {
  const [stillSince, setStillSince] = useState<number>();
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setStillSince(asked), STILL_WAITING_MS);
    return () => {
      clearTimeout(timer);
      setStillSince(undefined);
    };
  }, [pending, asked]);
  return pending && stillSince === asked;
}

/** "Matched “Tsukiyo no Panya” · title 82% · authors match · 21 chapters" */
export function evidenceText(series: Series): string {
  const e = series.evidence;
  return [
    e.matched_title ? `matched “${e.matched_title}”` : undefined,
    `title ${Math.round(e.title_score * 100)}%`,
    e.authors_match === undefined ? undefined : e.authors_match ? "authors match" : "authors differ",
    e.chapter_count !== undefined ? `${e.chapter_count} chapters` : undefined,
  ]
    .filter(Boolean)
    .join(" · ")
    .replace(/^./, (c) => c.toUpperCase());
}

function useWorkMutations(work: Work) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({
      predicate: (q) => typeof q.queryKey[1] === "string" && q.queryKey[1].startsWith("/works"),
    });
    void queryClient.invalidateQueries({ queryKey: ["library-index"] });
    refreshPageLists(queryClient, work.id);
  };
  const onError = (error: unknown) => toast.error(errorMessage(error));
  return {
    attach: $api.useMutation("post", "/works/{work_id}/series/{series_id}/attach", { onSuccess: refresh, onError }),
    detach: $api.useMutation("post", "/works/{work_id}/series/{series_id}/detach", { onSuccess: refresh, onError }),
    priority: $api.useMutation("patch", "/works/{work_id}/series/{series_id}", { onSuccess: refresh, onError }),
    // A pick that fails says so at once: the dialog's own message may be out of sight.
    add: $api.useMutation("post", "/works/{work_id}/series", {
      onSuccess: refresh,
      onError: (error: unknown) => toast.error(`Not attached: ${errorMessage(error)}`),
    }),
    match: $api.useMutation("post", "/works/{work_id}/match", {
      onSuccess: () => {
        refresh();
        toast.success(`Searching the sources for ${work.title}…`);
      },
      onError,
    }),
    path: (seriesId: string) => ({ params: { path: { work_id: work.id, series_id: seriesId } } }),
  };
}

export type WorkMutations = ReturnType<typeof useWorkMutations>;

/** How the work is matched on each source, with what's needed to fix it. */
export function SourcesPanel({ work }: { work: Work }) {
  const { user } = useMe();
  const canFix = user.role === "admin" || user.grants.may_manage_matches;
  const m = useWorkMutations(work);
  const [byUrl, setByUrl] = useState(false);
  const [asked, setAsked] = useState(0);
  const attached = work.sources.filter((s) => s.attached).length;
  const queue = $api.useQuery(
    "get",
    "/queue",
    {},
    { enabled: user.role === "admin" && work.sources.some((s) => s.status === "pending") },
  );
  // An older server sends no `resting`.
  const resting = queue.data?.resting?.filter((r) => r.kind === "match.source") ?? [];

  if (work.sources.length === 0) {
    return (
      <EmptyState title="No sources to search">
        There are no sources you can use. {user.role === "admin" ? "Add a source plugin in Admin." : "Ask your admin."}
      </EmptyState>
    );
  }
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-sm text-muted-foreground">
          Attached on {attached} of {work.sources.length} {work.sources.length === 1 ? "source" : "sources"}.
          {canFix ? null : " Ask your admin to fix matches."}
        </p>
        {canFix ? (
          <>
            <Button variant="outline" size="sm" onClick={() => setByUrl(true)}>
              <Link2 aria-hidden />
              Attach by URL
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={m.match.isPending}
              onClick={() =>
                m.match.mutate(
                  { params: { path: { work_id: work.id } }, body: {} },
                  { onSuccess: () => setAsked((n) => n + 1) },
                )
              }
            >
              <RefreshCw className={m.match.isPending ? "animate-spin" : undefined} aria-hidden />
              Search again
            </Button>
          </>
        ) : null}
      </div>
      <ul className="grid gap-3">
        {work.sources.map((state) => (
          <SourceRow
            key={state.source.id}
            work={work}
            state={state}
            rest={state.status === "pending" ? resting.find((r) => r.source_id === state.source.id) : undefined}
            asked={asked}
            canFix={canFix}
            m={m}
          />
        ))}
      </ul>
      <AttachUrlDialog work={work} open={byUrl} onOpenChange={setByUrl} m={m} />
    </div>
  );
}

function SourceRow({
  work,
  state,
  rest,
  asked,
  canFix,
  m,
}: {
  work: Work;
  state: SourceState;
  /** Why this pending search waits, when an admin looks and its source rests. */
  rest: QueueRest | undefined;
  asked: number;
  canFix: boolean;
  m: WorkMutations;
}) {
  const [searching, setSearching] = useState(false);
  const stillWaiting = useStillWaiting(state.status === "pending", asked);
  const waits = rest !== undefined || stillWaiting;
  const status = waits
    ? { label: rest ? "Waiting for the source" : "Still waiting", className: "text-muted-foreground" }
    : STATUS[state.status];
  const candidates = state.candidates.filter((c) => c.state === "candidate");
  const rejected = state.candidates.filter((c) => c.state === "rejected");
  return (
    <li className="grid gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <SourceIcon name={state.source.name} url={state.source.icon_url} className="size-7" />
        <span className="font-medium [overflow-wrap:anywhere]">{state.source.name}</span>
        <Badge variant="outline" className="uppercase">
          {state.source.lang}
        </Badge>
        {state.source.health.status !== "ok" ? <HealthBadge status={state.source.health.status} /> : null}
        <span className={cn("ml-auto inline-flex items-center gap-1 text-sm font-medium", status.className)}>
          {waits ? <Hourglass className="size-3.5" aria-hidden /> : null}
          {!waits && state.status === "pending" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
          {status.label}
        </span>
      </div>
      {waits ? (
        <p className="text-sm text-muted-foreground">
          {rest
            ? restText(rest)
            : "The search hasn't finished yet. It runs by itself; there is nothing you need to do."}
          {canFix ? " “Search again” asks right away." : null}
        </p>
      ) : null}
      {/* Also says how a series got here ("attached by hand"): red only when it went wrong. */}
      {state.message ? (
        <p
          className={cn(
            "text-sm [overflow-wrap:anywhere]",
            state.status === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {state.message}
        </p>
      ) : null}
      {state.queries.length > 0 && !state.attached ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">Searched: {state.queries.join(" · ")}</p>
      ) : null}
      {state.attached ? (
        <AttachedSeries key={state.attached.id} work={work} series={state.attached} canFix={canFix} m={m} />
      ) : null}
      {candidates.length > 0 ? (
        <div className="grid gap-2">
          <p className="text-sm font-medium">{state.attached ? "Other candidates" : "Is it one of these?"}</p>
          <ul className="grid gap-2">
            {candidates.map((series) => (
              <SeriesRow key={series.id} series={series}>
                {canFix ? (
                  <>
                    <Button size="sm" disabled={m.attach.isPending} onClick={() => m.attach.mutate(m.path(series.id))}>
                      <Check aria-hidden />
                      Attach
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Not ${series.title}`}
                      disabled={m.detach.isPending}
                      onClick={() => m.detach.mutate(m.path(series.id))}
                    >
                      <X aria-hidden />
                      Not it
                    </Button>
                  </>
                ) : null}
              </SeriesRow>
            ))}
          </ul>
        </div>
      ) : null}
      {rejected.length > 0 ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            {rejected.length} rejected {rejected.length === 1 ? "series" : "series"}
          </summary>
          <ul className="mt-2 grid gap-2">
            {rejected.map((series) => (
              <SeriesRow key={series.id} series={series}>
                {canFix ? (
                  <Button size="sm" variant="outline" onClick={() => m.attach.mutate(m.path(series.id))}>
                    Attach anyway
                  </Button>
                ) : null}
              </SeriesRow>
            ))}
          </ul>
        </details>
      ) : null}
      {canFix && state.source.capabilities.includes("search") ? (
        <div>
          {/* A source's name can be long and without spaces: it wraps rather than widening the page. */}
          <Button
            variant="ghost"
            size="sm"
            className="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal [overflow-wrap:anywhere]"
            onClick={() => setSearching(true)}
          >
            <Search aria-hidden />
            Search {state.source.name} yourself
          </Button>
          <SearchSourceDialog work={work} state={state} open={searching} onOpenChange={setSearching} m={m} />
        </div>
      ) : null}
    </li>
  );
}

function AttachedSeries({
  work,
  series,
  canFix,
  m,
}: {
  work: Work;
  series: Series;
  canFix: boolean;
  m: WorkMutations;
}) {
  const [priority, setPriority] = useState(String(series.priority));
  // The field holds its own value while typed in; a priority changed elsewhere takes its place.
  // Updated, not mounted again, so that the field keeps the keyboard.
  const [known, setKnown] = useState(series.priority);
  if (known !== series.priority) {
    setKnown(series.priority);
    setPriority(String(series.priority));
  }
  const priorityId = useId();
  const save = () => {
    const value = Number(priority);
    if (!Number.isInteger(value) || value === series.priority) return;
    m.priority.mutate({ ...m.path(series.id), body: { priority: Math.max(-1000, Math.min(1000, value)) } });
  };
  return (
    <SeriesRow series={series} attached as="div">
      {canFix ? (
        <>
          <div className="flex items-center gap-1.5">
            <label htmlFor={priorityId} className="text-xs text-muted-foreground">
              Priority
            </label>
            <Input
              id={priorityId}
              type="number"
              inputMode="numeric"
              title={`Priority of ${series.title} for ${work.title}`}
              className="h-8 w-20"
              min={-1000}
              max={1000}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              onBlur={save}
              onKeyDown={(e) => {
                if (e.key === "Enter") save();
              }}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={m.detach.isPending}
            onClick={() => m.detach.mutate(m.path(series.id))}
          >
            Detach
          </Button>
        </>
      ) : null}
    </SeriesRow>
  );
}

/** A series on a source: an item of a list of candidates, or the attached one on its own (`div`). */
function SeriesRow({
  series,
  attached,
  as: Row = "li",
  children,
}: {
  series: Series;
  attached?: boolean;
  as?: "li" | "div";
  children?: React.ReactNode;
}) {
  return (
    <Row
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-lg border p-2.5",
        attached ? "border-success/40 bg-success/5" : "bg-background",
      )}
    >
      <Cover url={series.cover_url} title={series.title} className="w-10 shrink-0 rounded" />
      <div className="min-w-0 flex-1 basis-48">
        <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium [overflow-wrap:anywhere]">
          {series.title}
          {series.url ? (
            <a
              href={series.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              aria-label={`Open ${series.title} on the source`}
              className="text-muted-foreground hover:text-foreground"
            >
              <ExternalLink className="size-3.5" aria-hidden />
            </a>
          ) : null}
          {attached ? (
            <Badge variant="secondary">{series.origin === "auto" ? "Attached automatically" : "Attached"}</Badge>
          ) : null}
          {attached && series.evidence.best_effort ? (
            <Badge variant="outline" className="border-warning" title="The source only guessed this series">
              <TriangleAlert className="text-warning" aria-hidden />
              Best guess
            </Badge>
          ) : null}
        </p>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{evidenceText(series)}</p>
        {series.evidence.source_authors.length > 0 ? (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            By {series.evidence.source_authors.join(", ")}
          </p>
        ) : null}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </Row>
  );
}

function AttachUrlDialog({
  work,
  open,
  onOpenChange,
  m,
}: {
  work: Work;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  m: WorkMutations;
}) {
  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next) m.add.reset();
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            m.add.mutate(
              { params: { path: { work_id: work.id } }, body: { url: formValues(event.currentTarget).url ?? "" } },
              {
                onSuccess: (series) => {
                  // The source's plugin only guessed the series from the URL: ask for a look.
                  if (series.evidence.best_effort) {
                    toast.warning(
                      `Attached ${series.title}, but this was a best guess. Check that it's the right series.`,
                    );
                  } else {
                    toast.success(`Attached ${series.title}.`);
                  }
                  close(false);
                },
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>Attach by URL</DialogTitle>
            <DialogDescription>Paste the address of the series on a source's site.</DialogDescription>
          </DialogHeader>
          {m.add.error ? <ErrorAlert error={m.add.error} title="Not attached" /> : null}
          <TextField label="Series URL" name="url" type="url" required autoFocus />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={m.add.isPending}>
              {m.add.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Attach
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** How the work already knows a search result. */
const MATCH_LABELS = { attached: "Attached", candidate: "Candidate", rejected: "Rejected" } as const;

function SearchSourceDialog({
  work,
  state,
  open,
  onOpenChange,
  m,
}: {
  work: Work;
  state: SourceState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  m: WorkMutations;
}) {
  const [query, setQuery] = useState(work.title);
  // The work's own search of the source: open to anyone who may fix matches (browsing a source
  // directly is for admins), and it says which results the work already knows.
  const search = $api.useMutation("post", "/works/{work_id}/sources/{source_id}/search");
  const run = () =>
    search.mutate({
      params: { path: { work_id: work.id, source_id: state.source.id } },
      body: { query, page: 1 },
    });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (next && !search.data) run();
        if (!next) m.add.reset();
      }}
    >
      <DialogContent className="sm:max-w-xl" onEscapeKeyDown={escapeClearsSearchFirst}>
        <DialogHeader>
          <DialogTitle>Search {state.source.name}</DialogTitle>
          <DialogDescription>Find {work.title} on this source and attach it.</DialogDescription>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            run();
          }}
        >
          <SearchInput aria-label="Search the source" className="flex-1" value={query} onChange={setQuery} />
          <Button type="submit" variant="outline" disabled={search.isPending}>
            {search.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Search aria-hidden />}
            Search
          </Button>
        </form>
        {search.error ? <ErrorAlert error={search.error} /> : null}
        {search.data?.series.length === 0 ? <p className="text-sm text-muted-foreground">Nothing found.</p> : null}
        <ul className="grid gap-2">
          {search.data?.series.map((series) => {
            // The error of an attach is shown on the result that was picked.
            const failed =
              m.add.error &&
              m.add.variables?.body.source_id === state.source.id &&
              m.add.variables.body.key === series.key
                ? m.add.error
                : undefined;
            return (
              <li key={series.key} className="grid gap-2 rounded-lg border p-2.5">
                <div className="flex items-center gap-3">
                  <Cover url={series.cover_url} title={series.title} className="w-10 shrink-0 rounded" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium [overflow-wrap:anywhere]">{series.title}</p>
                    <p className="truncate text-xs text-muted-foreground">{series.authors.join(", ")}</p>
                  </div>
                  {series.match ? <Badge variant="outline">{MATCH_LABELS[series.match.state]}</Badge> : null}
                  <Button
                    size="sm"
                    disabled={m.add.isPending || series.match?.state === "attached"}
                    onClick={() =>
                      m.add.mutate(
                        {
                          params: { path: { work_id: work.id } },
                          body: { source_id: state.source.id, key: series.key },
                        },
                        {
                          onSuccess: () => {
                            toast.success(`Attached ${series.title}.`);
                            onOpenChange(false);
                          },
                        },
                      )
                    }
                  >
                    {series.match?.state === "rejected" ? "Attach anyway" : "Attach"}
                  </Button>
                </div>
                {failed ? <ErrorAlert error={failed} title="Not attached" /> : null}
              </li>
            );
          })}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
