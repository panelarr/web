// SPDX-License-Identifier: GPL-3.0-or-later

import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import type { components } from "@/api/schema.gen";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Cover } from "@/features/catalog/cover";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import { deliberatePress } from "@/lib/deliberate-press";
import { formatDateTime } from "@/lib/format";
import { Confirm } from "./confirm";
import { MatchDialog } from "./match-dialog";
import { useTakeBack } from "./use-take-back";

type Request = components["schemas"]["EntryMatchRequest"];

/** For admins: matches asked for that only they may decide, and that aren't a pair of series. */
export function WaitingMatches({ fallbackId }: { fallbackId: string }) {
  const list = useInfiniteQuery({
    queryKey: ["get", "/system/entry-matches"],
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET("/system/entry-matches", {
        params: { query: { page_size: 10, ...(pageParam ? { page_token: pageParam } : {}) } },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_page_token || undefined,
  });
  const matches = list.data?.pages.flatMap((page) => page.matches) ?? [];
  // Held here: the row goes once the match is decided, and the dialog says what happened.
  const [reviewing, setReviewing] = useState<Request>();
  // The row somebody decided on goes, and the focus with it: it moves to what is left.
  const heading = useRef<HTMLHeadingElement>(null);
  const acted = useRef<string>(undefined);
  useEffect(() => {
    if (!acted.current || reviewing || matches.some((match) => match.work.id === acted.current)) return;
    acted.current = undefined;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused.isConnected) return;
    (heading.current ?? document.getElementById(fallbackId))?.focus();
  });
  if (!list.error && matches.length === 0 && !reviewing) return null;
  return (
    <section aria-label="Matches waiting for you" className="grid grid-cols-1 gap-3">
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        Matches waiting for you
      </h3>
      {list.error ? <ErrorAlert error={list.error} onRetry={() => void list.refetch()} /> : null}
      <ul className="grid grid-cols-1 gap-3">
        {matches.map((match) => (
          <li key={match.work.id}>
            <Waiting
              match={match}
              onDecide={() => {
                acted.current = match.work.id;
              }}
              onReview={() => {
                acted.current = match.work.id;
                setReviewing(match);
              }}
            />
          </li>
        ))}
      </ul>
      {list.hasNextPage ? (
        <Button
          variant="outline"
          className="justify-self-center"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
          More matches
        </Button>
      ) : null}
      {reviewing ? (
        <MatchDialog work={reviewing.work} entryId={reviewing.entry.id} onClose={() => setReviewing(undefined)} />
      ) : null}
    </section>
  );
}

function Waiting({ match, onDecide, onReview }: { match: Request; onDecide: () => void; onReview: () => void }) {
  const { work, entry } = match;
  const takeBack = useTakeBack(work.id);
  const [declining, setDeclining] = useState(false);
  return (
    <Card role="article" aria-label={`${work.title} and ${entry.title}`}>
      <CardContent className="flex flex-wrap items-center gap-3">
        <Cover url={work.cover_url} title={work.title} className="w-12 shrink-0 rounded" />
        <div className="min-w-0 flex-1 basis-40 text-sm [overflow-wrap:anywhere]">
          <Link to="/works/$workId" params={{ workId: work.id }} className="font-medium hover:underline">
            {work.title}
          </Link>
          <p>
            to the entry “{entry.title}”
            {[entry.year, label(TYPE_LABELS, entry.type)].filter(Boolean).map((fact) => ` · ${fact}`)}
          </p>
          <p className="text-xs text-muted-foreground">No metadata yet · asked {formatDateTime(match.asked_at)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={takeBack.isPending}
            aria-label={`Decline: ${work.title}`}
            onClickCapture={deliberatePress}
            onClick={() => setDeclining(true)}
          >
            Decline
          </Button>
          <Button size="sm" aria-label={`Review: ${work.title}`} onClick={onReview}>
            Review…
          </Button>
        </div>
      </CardContent>
      {declining ? (
        <Confirm
          title="Decline this match?"
          description={`“${work.title}” stays without metadata. “${entry.title}” then counts as not this series and isn't suggested again.`}
          confirm="Decline"
          onClose={() => setDeclining(false)}
          onConfirm={() => {
            onDecide();
            takeBack.mutate({ waitingFor: entry.id, done: "Declined." });
          }}
        />
      ) : null}
    </Card>
  );
}
