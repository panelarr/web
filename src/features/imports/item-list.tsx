// SPDX-License-Identifier: GPL-3.0-or-later

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Inbox, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { errorMessage } from "@/api/errors";
import { EmptyState, ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/format";
import { countItems, type Import, invalidateImports, isList, isRunning, plural } from "./imports";
import type { OutcomeTab } from "./imports-search";
import { type Answer, ItemRow } from "./item-row";

/** Rows shown at a time: an import holds thousands, the page never builds them all. */
export const PAGE_SIZE = 25;
/** The most choices one `items/resolve` call takes. */
const MAX_CHOICES = 100;

interface Chosen extends Answer {
  title: string;
}

/**
 * The series of an import, one page at a time, all of them or one outcome's. In the tabs that
 * ask for a choice, answers can be picked on the rows (also over several pages) and sent together.
 */
export function ItemList({
  item,
  outcome,
  total,
  label,
}: {
  item: Import;
  outcome: OutcomeTab | undefined;
  /** How many there are, when the import says. */
  total: number;
  label: string;
}) {
  // The page tokens that led here: the server pages forward only.
  const [tokens, setTokens] = useState<string[]>([""]);
  const [answers, setAnswers] = useState<ReadonlyMap<number, Chosen>>(new Map());
  const [refused, setRefused] = useState<ReadonlyMap<number, string>>(new Map());
  const top = useRef<HTMLDivElement>(null);
  const token = tokens.at(-1) as string;
  const page = useQuery({
    queryKey: ["get", "/me/imports/{id}/items", { id: item.id, outcome, token }],
    queryFn: async () => {
      const { data } = await api.GET("/me/imports/{id}/items", {
        params: {
          path: { id: item.id },
          query: { page_size: PAGE_SIZE, ...(outcome ? { outcome } : {}), ...(token ? { page_token: token } : {}) },
        },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    placeholderData: keepPreviousData,
  });
  const rows = page.data?.items ?? [];
  const next = page.data?.next_page_token;

  // Answers can empty the last page: step back to the one before.
  const emptied = page.data && !page.isPlaceholderData && rows.length === 0 && tokens.length > 1;
  useEffect(() => {
    if (emptied) setTokens((t) => t.slice(0, -1));
  }, [emptied]);

  const go = (to: string[]) => {
    setTokens(to);
    top.current?.scrollIntoView?.({ block: "start" });
  };
  const answer = (idx: number, title: string, chosen: Answer | undefined) => {
    setAnswers((before) => {
      const after = new Map(before);
      if (chosen) after.set(idx, { ...chosen, title });
      else after.delete(idx);
      return after;
    });
  };

  const askable = (outcome === "needs_choice" || outcome === "not_found") && !isRunning(item.state);
  const start = (tokens.length - 1) * PAGE_SIZE;
  return (
    <div ref={top} className="grid scroll-mt-20 grid-cols-1 gap-3">
      {page.error ? <ErrorAlert error={page.error} onRetry={() => void page.refetch()} /> : null}
      {page.isPending ? <Loading /> : null}
      {page.data && rows.length === 0 && tokens.length === 1 ? (
        <EmptyState icon={<Inbox />} title={`No ${isList(item) ? "titles" : "series"} here`} className="py-10" />
      ) : null}
      {rows.length > 0 ? (
        <ul
          className="divide-y overflow-hidden rounded-xl border bg-card"
          aria-label={label}
          aria-busy={page.isPlaceholderData}
        >
          {rows.map((row) => (
            <li key={row.idx}>
              <ItemRow
                item={item}
                row={row}
                askable={askable}
                answer={answers.get(row.idx)}
                refused={refused.get(row.idx)}
                onAnswer={(chosen) => answer(row.idx, row.title, chosen)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {tokens.length > 1 || next ? (
        <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" disabled={tokens.length === 1} onClick={() => go(tokens.slice(0, -1))}>
            Previous
          </Button>
          <p className="text-sm text-muted-foreground tabular-nums" role="status">
            {rows.length > 0 ? `${formatNumber(start + 1)}–${formatNumber(start + rows.length)}` : ""}
            {total >= start + rows.length ? ` of ${formatNumber(total)}` : ""}
          </p>
          <Button
            variant="outline"
            disabled={!next || page.isPlaceholderData}
            onClick={() => next && go([...tokens, next])}
          >
            Next
          </Button>
        </nav>
      ) : null}
      {askable && answers.size > 0 ? (
        <AnswerBar
          item={item}
          answers={answers}
          onClear={() => {
            setAnswers(new Map());
            setRefused(new Map());
          }}
          onSent={(left, why) => {
            setAnswers((before) => new Map([...before].filter(([idx]) => left.has(idx))));
            setRefused(why);
          }}
        />
      ) : null}
    </div>
  );
}

/** The picked answers as `items/resolve` takes them, a call's worth at a time. */
export function choiceBatches(chosen: ReadonlyArray<[number, Answer]>) {
  const batches = [];
  for (let at = 0; at < chosen.length; at += MAX_CHOICES) {
    batches.push(
      chosen
        .slice(at, at + MAX_CHOICES)
        .map(([idx, c]) => (c.entryId ? { idx, entry_id: c.entryId } : { idx, skip: true })),
    );
  }
  return batches;
}

/** Sends the picked answers, at most 100 in a call, and keeps the ones the server refused. */
function AnswerBar({
  item,
  answers,
  onClear,
  onSent,
}: {
  item: Import;
  answers: ReadonlyMap<number, Chosen>;
  onClear: () => void;
  onSent: (left: ReadonlySet<number>, refused: ReadonlyMap<number, string>) => void;
}) {
  const queryClient = useQueryClient();
  const send = useMutation({
    mutationFn: async (chosen: Array<[number, Chosen]>) => {
      const refused = new Map<number, string>();
      let resolved = 0;
      let skipped = 0;
      // What a call answered stays done when a later one fails.
      const sent = new Set<number>();
      try {
        for (const choices of choiceBatches(chosen)) {
          const { data } = await api.POST("/me/imports/{id}/items/resolve", {
            params: { path: { id: item.id } },
            body: { choices },
          });
          if (!data) throw new Error("The server answered without data.");
          resolved += data.resolved;
          skipped += data.skipped;
          for (const result of data.results) {
            if (result.status === "refused") refused.set(result.idx, refusal(result.code, result.message));
            else sent.add(result.idx);
          }
        }
      } finally {
        if (sent.size > 0 || refused.size > 0) {
          onSent(new Set(chosen.map(([idx]) => idx).filter((idx) => !sent.has(idx))), refused);
        }
        void invalidateImports(queryClient);
      }
      return { resolved, skipped, refused: refused.size };
    },
    onSuccess: ({ resolved, skipped, refused }) => {
      const parts = [
        resolved > 0 ? `chose ${countItems(item, resolved)}` : "",
        skipped > 0 ? `skipped ${formatNumber(skipped)}` : "",
        refused > 0 ? `${formatNumber(refused)} refused` : "",
      ].filter(Boolean);
      const text = parts.join(", ");
      toast[refused > 0 ? "warning" : "success"](`${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
    },
  });
  return (
    // Above the phone's bottom bar, and in reach however far down the page is.
    <section
      aria-label="Your answers"
      className="sticky bottom-[calc(var(--bottom-nav-h)+env(safe-area-inset-bottom)+0.5rem)] z-20 grid gap-2 rounded-xl border bg-card p-3 shadow-lg md:bottom-4"
    >
      {send.error ? (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {errorMessage(send.error)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-sm font-medium">{plural(answers.size, "answer")} picked</p>
        <Button variant="ghost" size="sm" disabled={send.isPending} onClick={onClear}>
          Clear
        </Button>
        <Button size="sm" disabled={send.isPending} onClick={() => send.mutate([...answers])}>
          {send.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save answers
        </Button>
      </div>
    </section>
  );
}

/** Why one choice was refused, in the words the page uses elsewhere. */
function refusal(code: string | undefined, message: string | undefined): string {
  if (code === "import_preview_unfinished") {
    return "Matching stopped before it was done: preview the list again, then choose.";
  }
  return message || "That choice was refused.";
}
