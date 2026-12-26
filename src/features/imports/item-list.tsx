// SPDX-License-Identifier: GPL-3.0-or-later

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { EmptyState, ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/format";
import type { AnswerStore, Pick } from "./answers";
import { appliesAtOnce, type Import, isList, isRunning } from "./imports";
import type { OutcomeTab } from "./imports-search";
import { ItemRow } from "./item-row";

/** Rows shown at a time: an import holds thousands, the page never builds them all. */
export const PAGE_SIZE = 25;
/**
 * The series of an import, one page at a time, all of them or one outcome's. In the tabs that
 * ask for a choice, answers are picked on the rows.
 */
export function ItemList({
  item,
  outcome,
  total,
  label,
  store,
  picks,
}: {
  item: Import;
  outcome: OutcomeTab | undefined;
  /** How many there are, when the import says. */
  total: number;
  label: string;
  store: AnswerStore;
  picks: ReadonlyMap<number, Pick>;
}) {
  // The page tokens that led here: the server pages forward only.
  const [tokens, setTokens] = useState<string[]>([""]);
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
  useEffect(() => store.forgetSaved(page.dataUpdatedAt), [store, page.dataUpdatedAt]);

  // Answers can empty the last page: step back to the one before.
  const emptied = page.data && !page.isPlaceholderData && rows.length === 0 && tokens.length > 1;
  useEffect(() => {
    if (emptied) setTokens((t) => t.slice(0, -1));
  }, [emptied]);

  const go = (to: string[]) => {
    setTokens(to);
    top.current?.scrollIntoView?.({ block: "start" });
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
                pick={picks.get(row.idx)}
                onAnswer={(want) => store.answer(row, want, !appliesAtOnce(item))}
                store={store}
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
    </div>
  );
}
