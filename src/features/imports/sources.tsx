// SPDX-License-Identifier: GPL-3.0-or-later

import { keepPreviousData, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Loader2, Unplug } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { isApiError } from "@/api/errors";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatNumber } from "@/lib/format";
import {
  applyAction,
  applyCounts,
  type Import,
  type ImportItem,
  type ImportOutcome,
  importQuery,
  invalidateImports,
  isList,
  isRunning,
  isUnanswered,
  plural,
} from "./imports";
import { StartError } from "./start-error";

// Sources that didn't answer. Before apply they leave series without a match, which "Match again"
// takes up; after it, series imported without their source, which can be asked for again.

/** The series of an import that `match`, read page by page until there are `enough`. */
async function collect(
  importId: string,
  outcome: ImportOutcome | undefined,
  match: (row: ImportItem) => boolean,
  enough = Number.POSITIVE_INFINITY,
): Promise<ImportItem[]> {
  const found: ImportItem[] = [];
  let token = "";
  do {
    const { data } = await api.GET("/me/imports/{id}/items", {
      params: {
        path: { id: importId },
        query: { page_size: 200, ...(outcome ? { outcome } : {}), ...(token ? { page_token: token } : {}) },
      },
    });
    if (!data) throw new Error("The server answered without data.");
    found.push(...data.items.filter(match));
    token = data.next_page_token;
  } while (token && found.length < enough);
  return found;
}

/** How many of a backup's series need a choice because their source didn't answer. */
export function useUnanswered(item: Import | undefined): { count: number; known: boolean } {
  const open = item?.outcomes.find((o) => o.outcome === "needs_choice")?.series ?? 0;
  const enabled = item !== undefined && !isList(item) && !isRunning(item.state) && open > 0;
  const { data, isPlaceholderData } = useQuery({
    queryKey: ["get", "/me/imports/{id}/unanswered", { id: item?.id, revision: item?.revision }],
    queryFn: async () => (await collect(item?.id as string, "needs_choice", isUnanswered)).length,
    enabled,
    placeholderData: keepPreviousData,
  });
  const settled = item !== undefined && !isRunning(item.state);
  return {
    count: enabled ? (data ?? 0) : 0,
    known: settled && (!enabled || (data !== undefined && !isPlaceholderData)),
  };
}

/** How many series the last "Match again" of a backup asked about. */
const matchedKey = (importId: string) => ["import-matched", importId] as const;

export function rememberMatched(queryClient: ReturnType<typeof useQueryClient>, importId: string, asked: number) {
  queryClient.setQueryDefaults(matchedKey(importId).slice(0, 1), { gcTime: Number.POSITIVE_INFINITY });
  queryClient.setQueryData(matchedKey(importId), asked);
}

/** What came of matching a backup again, once it's done and the series were counted. */
export function Rematched({ item, left }: { item: Import; left: number | undefined }) {
  const { data: asked } = useQuery<number>({
    queryKey: matchedKey(item.id),
    queryFn: skipToken,
    gcTime: Number.POSITIVE_INFINITY,
  });
  if (asked === undefined || left === undefined || isRunning(item.state)) return null;
  return (
    <p role="status" className="rounded-xl border bg-card p-4 text-sm font-medium">
      {outcomeOfMatching(asked, left)}
    </p>
  );
}

function outcomeOfMatching(asked: number, left: number): string {
  if (left === 0) return `Matched again: every source asked has answered (${plural(asked, "series", "series")}).`;
  const without = `${plural(left, "series", "series")} still ${left === 1 ? "has" : "have"} no answer from the source`;
  return left >= asked
    ? `Matched again, but no source answered: ${without}. Try again later.`
    : `Matched again: ${formatNumber(asked - left)} got an answer, ${without}. Try again later.`;
}

/** How many series the last "Ask the sources again" was about, for as long as the app runs. */
const askedKey = (importId: string) => ["import-asked", importId] as const;

function useAsked(importId: string): number | undefined {
  return useQuery<number>({ queryKey: askedKey(importId), queryFn: skipToken, gcTime: Number.POSITIVE_INFINITY }).data;
}

/** The run that asks again, followed live: it counts only the series it asks for. */
export function AskedProgress({ item }: { item: Import }) {
  const asked = useAsked(item.id);
  const left = Math.max(0, item.progress.total - item.progress.done);
  // Started elsewhere or before a reload, only what is left is known.
  const of = asked !== undefined && asked >= left ? asked : undefined;
  return (
    <>
      <p className="text-sm tabular-nums">
        {of !== undefined
          ? `${formatNumber(of - left)} of ${plural(of, "series", "series")} asked`
          : `${plural(left, "series", "series")} left to ask`}
      </p>
      <Progress value={of ? Math.round(((of - left) / of) * 100) : undefined} aria-label="Asking the sources again" />
    </>
  );
}

/** After apply: the series imported without their source, and asking for them again. */
export function WithoutSource({ item }: { item: Import }) {
  const queryClient = useQueryClient();
  const asked = useAsked(item.id);
  const [showing, setShowing] = useState(false);
  const count = item.without_source ?? 0;
  const attach = $api.useMutation("post", "/me/imports/{id}/attach", {
    onSuccess: (applying) => {
      queryClient.setQueryDefaults(askedKey(item.id).slice(0, 1), { gcTime: Number.POSITIVE_INFINITY });
      queryClient.setQueryData(askedKey(item.id), count);
      queryClient.setQueryData(importQuery(item.id).queryKey, applying);
      void invalidateImports(queryClient);
    },
    onError: (error) => {
      // The toast stays where the panel may not: with nothing left to ask it goes away.
      if (isApiError(error, "import_nothing_to_attach")) toast.info("No series is waiting for its source any more.");
      void invalidateImports(queryClient);
    },
  });
  const applied = item.state === "done" || item.state === "cancelled" || item.state === "failed";
  if (isList(item) || !applied || (count === 0 && asked === undefined)) return null;
  // The server asks again only once apply has nothing left to go through.
  const resumeFirst = applyAction(item) === "resume" && applyCounts(item).going > 0;
  return (
    <section aria-label="Without their source" className="grid gap-3 rounded-xl border bg-card p-4 text-sm">
      {asked !== undefined ? (
        <p role="status" className="font-medium">
          {outcomeOfAsking(asked, count, item.state === "cancelled")}
        </p>
      ) : null}
      {count > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1 basis-60">
              <h2 className="flex items-center gap-2 font-medium">
                <Unplug className="size-4 shrink-0" aria-hidden />
                {plural(count, "series", "series")} imported without {count === 1 ? "its" : "their"} source
              </h2>
              <p className="text-muted-foreground">
                The source didn't answer during the import. The reading is in your library, placed by chapter number.
                Asking again attaches the source; nothing is imported twice.
                {resumeFirst ? " Resume the import first." : ""}
              </p>
            </div>
            <Button
              // Large text on a small phone: the words wrap, the page doesn't widen.
              className="h-auto min-h-9 max-w-full py-1.5 whitespace-normal"
              disabled={attach.isPending || resumeFirst}
              onClick={() => attach.mutate({ params: { path: { id: item.id } } })}
            >
              {attach.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Ask the sources again
            </Button>
          </div>
          {isApiError(attach.error, "import_running") ? (
            <StartError error={attach.error} title="Couldn't ask the sources" />
          ) : attach.error && !isApiError(attach.error, "import_nothing_to_attach") ? (
            <ErrorAlert error={attach.error} title="Couldn't ask the sources" />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="justify-self-start"
            aria-expanded={showing}
            onClick={() => setShowing(!showing)}
          >
            {showing ? "Hide them" : "Show which"}
          </Button>
          {showing ? <Which importId={item.id} count={count} /> : null}
        </>
      ) : null}
    </section>
  );
}

function outcomeOfAsking(asked: number, left: number, stopped: boolean): string {
  const settled = Math.max(0, asked - left);
  if (left === 0) {
    return `Asked again: ${asked === 1 ? "the series no longer waits for its" : `all ${formatNumber(asked)} series no longer wait for their`} source.`;
  }
  const still = `${plural(left, "series", "series")} still ${left === 1 ? "does" : "do"}`;
  if (stopped) return `Asking was stopped: ${formatNumber(settled)} settled, ${still} without a source.`;
  if (settled === 0) return `Asked again, but no source answered: ${still} without one. Try again later.`;
  return `Asked again: ${formatNumber(settled)} no longer ${settled === 1 ? "waits" : "wait"}, ${still}. Try again later.`;
}

/** Rows of the list shown at first, and more with each press. */
const FIRST = 25;
const MORE = 100;

/** Which series are without their source, read only when asked for. */
function Which({ importId, count }: { importId: string; count: number }) {
  const [shown, setShown] = useState(FIRST);
  const rows = useQuery({
    queryKey: ["get", "/me/imports/{id}/without-source", { id: importId, count }],
    queryFn: () => collect(importId, undefined, (row) => row.without_source === true, count),
  });
  if (rows.isError) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-destructive">
          Couldn't read which ones.
        </p>
        <Button variant="outline" size="sm" onClick={() => void rows.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!rows.data) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Looking them up…
      </p>
    );
  }
  return (
    <>
      <ul aria-label="Series without their source" className="divide-y rounded-lg border">
        {rows.data.slice(0, shown).map((row) => (
          <li key={row.idx} className="flex items-center gap-3 px-3 py-2">
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <p className="font-medium">{row.title}</p>
              <p className="text-xs text-muted-foreground">{row.source_name || "Unknown source"}</p>
            </div>
            {row.work_id ? (
              <Link
                to="/works/$workId"
                params={{ workId: row.work_id }}
                aria-label={`Open ${row.title}`}
                className="shrink-0 font-medium underline underline-offset-4"
              >
                Open
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
      {rows.data.length > shown ? (
        <Button variant="outline" size="sm" className="justify-self-center" onClick={() => setShown(shown + MORE)}>
          Show more ({formatNumber(rows.data.length - shown)})
        </Button>
      ) : null}
    </>
  );
}

/** A new run over the import makes the last answer about asking old. */
export function forgetAsked(queryClient: ReturnType<typeof useQueryClient>, importId: string) {
  queryClient.removeQueries({ queryKey: askedKey(importId) });
  queryClient.removeQueries({ queryKey: matchedKey(importId) });
  // Counted again: the source may have answered and left the numbers as they were.
  queryClient.removeQueries({ queryKey: ["get", "/me/imports/{id}/unanswered"] });
}
