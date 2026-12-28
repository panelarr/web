// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Loader2, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { ApiError, errorMessage } from "@/api/errors";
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
import { Cover } from "@/features/catalog/cover";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import { LIBRARY_INDEX_KEY } from "@/features/catalog/library-index";
import { markAdded, useMayAdd } from "./search";
import { isBusy, SourceError } from "./source-error";

type WorkSummary = components["schemas"]["WorkSummary"];

/** What the dialog asks: which of these entries, or none, because the catalogue couldn't be asked. */
type Question = { candidates: components["schemas"]["EntryCandidate"][] } | { unasked: unknown };

/** The metadata service is down, not set up or refusing: adding without it still works. */
function catalogueUnasked(error: unknown): boolean {
  return error instanceof ApiError && error.code.startsWith("meta_");
}

/**
 * Adds what's on a source to the library. A clear match is added at once; otherwise the user
 * picks which catalogue entry it is, or adds it without one.
 */
export function AddFromSource({
  sourceId,
  sourceName,
  seriesKey,
  title,
}: {
  sourceId: string;
  sourceName: string;
  seriesKey: string;
  title: string;
}) {
  const mayAdd = useMayAdd();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState<Question>();
  // The server may wait for the source's turn before it answers: a countdown starts then.
  const [failedAt, setFailedAt] = useState(0);
  const source = { source_id: sourceId, key: seriesKey };

  const done = async (work: WorkSummary) => {
    setQuestion(undefined);
    markAdded(queryClient, sourceId, seriesKey, work.id);
    void queryClient.invalidateQueries({ queryKey: LIBRARY_INDEX_KEY });
    void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[1] === "/works/{work_id}" });
    toast.success(work.unmatched ? `Added ${work.title} without metadata.` : `Added ${work.title}.`);
    // With an entry, on its sources, like an add from the catalogue: what's attached shows
    // there first. Without one, this source's series is all there is: its chapters.
    await navigate({
      to: "/works/$workId",
      params: { workId: work.id },
      search: work.unmatched ? {} : { tab: "sources" },
    });
  };
  const find = $api.useMutation("post", "/library/from-source", {
    onSuccess: (result) => {
      if (result.added && result.entry) void done(result.entry.work);
      else setQuestion({ candidates: result.candidates });
    },
    onError: (error, { body }) => {
      setFailedAt(Date.now());
      if (!body.without_entry && catalogueUnasked(error)) setQuestion({ unasked: error });
    },
  });
  const add = $api.useMutation("post", "/library", { onSuccess: (entry) => void done(entry.work) });
  const busy = find.isPending || add.isPending;
  const start = () => {
    add.reset();
    find.mutate({ body: source });
  };
  const withoutEntry = () => find.mutate({ body: { ...source, without_entry: true } });
  const close = () => {
    setQuestion(undefined);
    find.reset();
    add.reset();
  };

  // What went wrong with the last attempt; the catalogue not answering is a question instead.
  const failed = find.error && !(find.variables?.body.without_entry !== true && catalogueUnasked(find.error));
  const failure = failed ? (
    isBusy(find.error) ? (
      <SourceError
        error={find.error}
        at={failedAt}
        source={sourceName}
        onRetry={() => find.variables && find.mutate(find.variables)}
      />
    ) : (
      <ErrorAlert error={find.error} title="Not added" />
    )
  ) : null;

  const candidates = question && "candidates" in question ? question.candidates : [];
  return (
    <>
      <Button disabled={!mayAdd || busy} onClick={start}>
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
        Add to library
      </Button>
      {question === undefined && failure ? <div className="w-full">{failure}</div> : null}
      <Dialog open={question !== undefined} onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-xl">
          {question && "unasked" in question ? (
            <DialogHeader>
              <DialogTitle>The catalogue couldn't be asked</DialogTitle>
              <DialogDescription className="[overflow-wrap:anywhere]">
                So it isn't known which work “{title}” is. {errorMessage(question.unasked)}
              </DialogDescription>
            </DialogHeader>
          ) : (
            <DialogHeader>
              <DialogTitle>Which work is it?</DialogTitle>
              <DialogDescription className="[overflow-wrap:anywhere]">
                Panelarr keeps one entry per work. Pick the catalogue entry “{title}” belongs to.
              </DialogDescription>
            </DialogHeader>
          )}
          {add.error ? <ErrorAlert error={add.error} title="Not added" /> : null}
          {question && "candidates" in question && candidates.length === 0 ? (
            <p className="text-sm text-muted-foreground">No likely entry in the catalogue.</p>
          ) : null}
          {candidates.length > 0 ? (
            <ul className="grid grid-cols-1 gap-2">
              {candidates.map((candidate) => (
                <li key={candidate.entry.id} className="flex items-center gap-3 rounded-lg border p-2.5">
                  <Cover
                    url={candidate.entry.cover?.url}
                    title={candidate.entry.title}
                    className="w-12 shrink-0 rounded"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium [overflow-wrap:anywhere]">{candidate.entry.title}</p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {[
                        candidate.entry.year,
                        label(TYPE_LABELS, candidate.entry.type),
                        `title ${Math.round(candidate.score * 100)}%`,
                        candidate.matched_title && candidate.matched_title !== candidate.entry.title
                          ? `as “${candidate.matched_title}”`
                          : undefined,
                        candidate.authors_match === undefined
                          ? undefined
                          : candidate.authors_match
                            ? "authors match"
                            : "authors differ",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      find.reset();
                      add.mutate({ body: { entry_id: candidate.entry.id, source } });
                    }}
                  >
                    This one
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="grid grid-cols-1 gap-2 border-t pt-4">
            {failure}
            <Button
              variant="outline"
              className="h-auto min-h-9 whitespace-normal"
              disabled={busy}
              onClick={() => {
                add.reset();
                withoutEntry();
              }}
            >
              {find.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              {candidates.length > 0 ? "None of these: add without metadata" : "Add without metadata"}
            </Button>
            <p className="text-xs text-muted-foreground">
              It keeps the source's title, cover and description, and counts as unrated.
            </p>
          </div>
          <DialogFooter>
            <Button variant="ghost" asChild>
              <Link to="/browse" search={{ q: title }}>
                Search the catalogue instead
              </Link>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
