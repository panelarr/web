// SPDX-License-Identifier: GPL-3.0-or-later

import { type InfiniteData, type QueryClient, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { MANUAL } from "@/api/events";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { VirtualList } from "@/components/virtual-list";
import { Cover } from "@/features/catalog/cover";
import { cn } from "@/lib/utils";
import { itemNote, type Place, type Reader, reasonCode, reasonTitle } from "./reasons";
import { ITEM_STATE, type ItemState, plural, type UpdateRun } from "./runs";

type Item = components["schemas"]["UpdateRunItem"];

/** The server's largest page: a list of 10,000 lines is read as it is asked for. */
const PAGE = 200;
/** At most one reading of the list in this long, however often the run changes. */
export const LIST_REFRESH = { ms: 4_000 };
/** More loaded pages than this aren't read again by themselves. */
const LIVE_PAGES = 3;
/** How long the server keeps the lines of a run that has ended. */
const KEPT_MS = 7 * 86_400_000;

const TONE: Record<ItemState, string> = {
  failed: "text-destructive",
  waiting: "text-warning",
  checking: "text-info",
  queued: "text-muted-foreground",
  done: "text-success",
  skipped: "text-muted-foreground",
  cancelled: "text-muted-foreground",
};

const itemsKey = (runId: string, state: ItemState | undefined) => ["update-items", runId, state ?? "all"] as const;

/**
 * For a filter that is opened again: every page loaded before would be read again, one after the
 * other, so only the first is kept.
 */
export function keepFirstPage(client: QueryClient, runId: string, state: ItemState | undefined) {
  client.setQueryData<InfiniteData<unknown>>(itemsKey(runId, state), (old) =>
    old ? { pages: old.pages.slice(0, 1), pageParams: old.pageParams.slice(0, 1) } : old,
  );
}

const LINK = "w-fit py-1 text-sm underline underline-offset-4";

/** Where the next step of a line is taken. */
function PlaceLink({ place, item }: { place: Place; item: Item }) {
  const about = <span className="sr-only">: {item.work_title}</span>;
  if (place === "series") {
    return (
      <Link to="/works/$workId" params={{ workId: item.work_id }} search={{ tab: "sources" }} className={LINK}>
        Its sources{about}
      </Link>
    );
  }
  if (place === "sources") {
    return (
      <Link to="/admin/sources" className={LINK}>
        Admin → Sources{about}
      </Link>
    );
  }
  return place === "plugins" ? (
    <Link to="/admin/plugins" className={LINK}>
      Admin → Plugins{about}
    </Link>
  ) : (
    <Link to="/admin/network" search={{ tab: "solvers" }} className={LINK}>
      Solvers{about}
    </Link>
  );
}

/** How often each reason occurs, when that says more than the lines do one by one. */
function Reasons({ items }: { items: Item[] }) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const title = reasonTitle(reasonCode(item.error_code));
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  if (counts.size === items.length) return null;
  return (
    <ul aria-label="Why they failed" className="mb-2 grid gap-1 text-sm">
      {[...counts]
        .sort(([, a], [, b]) => b - a)
        .map(([title, count]) => (
          <li key={title}>
            <span className="font-medium tabular-nums">{plural(count, "series", "series")}:</span> {title}
          </li>
        ))}
    </ul>
  );
}

function ItemRow({ item, reader }: { item: Item; reader: Reader }) {
  const note = itemNote(item, reader);
  return (
    <div className="flex gap-3 border-b py-3 [overflow-wrap:anywhere]">
      <Cover url={item.work_cover_url} title={item.work_title} className="w-10 shrink-0 self-start rounded" />
      <div className="grid min-w-0 flex-1 content-start gap-0.5">
        <div className="flex items-start justify-between gap-2">
          <Link
            to="/works/$workId"
            params={{ workId: item.work_id }}
            className="min-w-0 font-medium underline-offset-4 hover:underline"
          >
            {item.work_title}
          </Link>
          <span className={cn("shrink-0 text-xs font-medium", TONE[item.state])}>{ITEM_STATE[item.state]}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {[item.source_name ?? "A source", item.new_chapters ? plural(item.new_chapters, "new chapter") : ""]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {note ? <p className="text-sm">{note.text}</p> : null}
        {note?.links ? (
          <div className="flex flex-wrap gap-x-4">
            {note.links.map((place) => (
              <PlaceLink key={place} place={place} item={item} />
            ))}
          </div>
        ) : null}
        {item.error ? (
          <details className="text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer py-1 underline underline-offset-4">
              Details<span className="sr-only"> of {item.work_title}</span>
            </summary>
            <p>{item.error}</p>
          </details>
        ) : null}
      </div>
    </div>
  );
}

/** The series of a run, a page at a time, followed while it goes on. */
export function RunItems({ run, state }: { run: UpdateRun; state: ItemState | undefined }) {
  const queryClient = useQueryClient();
  const { user } = useMe();
  const admin = user.role === "admin";
  const reader: Reader = { admin, fixer: admin || user.grants.may_manage_matches };
  const queryKey = itemsKey(run.id, state);
  const list = useInfiniteQuery({
    queryKey,
    meta: MANUAL,
    // Events don't read it again, so opening a filter does.
    staleTime: 0,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET("/updates/runs/{run_id}/items", {
        params: {
          path: { run_id: run.id },
          query: { page_size: PAGE, ...(state ? { state } : {}), ...(pageParam ? { page_token: pageParam } : {}) },
        },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_page_token || undefined,
  });
  const pages = list.data?.pages.length ?? 0;
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  // The run's counts say that lines changed.
  const counts = `${run.state} ${Object.values(run.counts).join(" ")}`;
  const [outdated, setOutdated] = useState(false);
  const read = useRef({ counts, at: 0 });
  const { refetch, isFetching } = list;
  useEffect(() => {
    // A reading under way is left to finish, the next page above all: reading again would
    // drop it. This runs again once it is done.
    if (isFetching || read.current.counts === counts) return;
    if (pages > LIVE_PAGES) {
      setOutdated(true);
      return;
    }
    const timer = setTimeout(
      () => {
        read.current = { counts, at: Date.now() };
        void refetch();
      },
      Math.max(0, read.current.at + LIST_REFRESH.ms - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [counts, pages, refetch, isFetching]);
  const refresh = () => {
    read.current = { counts, at: Date.now() };
    setOutdated(false);
    void queryClient.resetQueries({ queryKey });
  };

  const pruned =
    !state && run.counts.total > 0 && run.finished_at && Date.now() - Date.parse(run.finished_at) > KEPT_MS;
  return (
    <>
      {outdated ? (
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm">
          The update has moved on since this list was read.
          <Button variant="outline" size="sm" onClick={refresh}>
            Read it again
          </Button>
        </p>
      ) : null}
      {list.error ? <ErrorAlert error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.isPending ? <Loading /> : null}
      {list.data && items.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {pruned
            ? "The list of series is kept for 7 days after an update; only the counts remain."
            : state
              ? `No series is ${ITEM_STATE[state].toLowerCase()}.`
              : "No series to show."}
        </p>
      ) : null}
      {/* Counted only when every failed line is here. */}
      {state === "failed" && !list.hasNextPage ? <Reasons items={items} /> : null}
      {items.length > 0 ? (
        <VirtualList
          label="Series in this update"
          items={items}
          getKey={(item) => item.series_id}
          estimateSize={88}
          renderItem={(item) => <ItemRow item={item} reader={reader} />}
        />
      ) : null}
      {list.hasNextPage ? (
        <div className="mt-4 flex justify-center">
          <Button
            variant="outline"
            disabled={list.isFetchingNextPage}
            onClick={() => {
              // This drops a re-reading under way: do it afterwards.
              if (list.isRefetching) read.current.counts = "";
              void list.fetchNextPage();
            }}
          >
            {list.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Show more series
          </Button>
        </div>
      ) : null}
    </>
  );
}
