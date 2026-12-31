// SPDX-License-Identifier: GPL-3.0-or-later

import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { BellDot, ChevronDown, Download, EllipsisVertical, HardDriveDownload, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { errorMessage } from "@/api/errors";
import { useMe } from "@/auth/session";
import { EmptyState, ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Cover } from "@/features/catalog/cover";
import { useCanDownload } from "@/features/downloads/use-downloads";
import { UpdatePanel } from "@/features/updates/update-panel";
import { groupUpdates, type UpdateItem, type UpdateRow, updateLabel } from "@/features/updates/updates";
import { staleReason, statusOptions } from "@/features/updates/use-run";
import { formatNumber, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/updates")({
  component: UpdatesPage,
});

const FEED = ["updates"] as const;

/** New chapters in the works of your library, by day, one row per series. */
function UpdatesPage() {
  const queryClient = useQueryClient();
  const feed = useInfiniteQuery({
    queryKey: FEED,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET("/me/updates", {
        params: { query: { page_size: 60, ...(pageParam ? { page_token: pageParam } : {}) } },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_page_token || undefined,
  });
  // While a check runs, ask how it's going; when it ends, the feed is fetched again. Checks that
  // wait for a source can go on for hours, so they are asked about less often. An update that
  // starts by itself is seen at the next look.
  const status = useQuery({
    ...statusOptions(),
    refetchInterval: (query) => {
      const data = query.state.data;
      if ((data?.checking ?? 0) > 0) return 2_000;
      if (data?.active_run || data?.everyone_run) return 5_000;
      return (data?.waiting ?? 0) > 0 ? 30_000 : 60_000;
    },
  });
  const checking = status.data?.checking ?? 0;
  const stale = staleReason(status);
  // Your own update's card counts what it checks; this counts every check of your library.
  const own = Boolean(status.data?.active_run);
  const waiting = status.data?.waiting ?? 0;
  const before = useRef({ checking: 0, waiting: 0 });
  useEffect(() => {
    const ended = (before.current.checking > 0 && checking === 0) || waiting < before.current.waiting;
    if (ended) void queryClient.invalidateQueries({ queryKey: FEED });
    before.current = { checking, waiting };
  }, [checking, waiting, queryClient]);
  const isAdmin = useMe().user.role === "admin";
  const items = feed.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <header className="mb-3 flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1">
        <h1 className="mr-auto text-2xl font-semibold tracking-tight">Updates</h1>
        <Link to="/updates/runs" className="text-sm underline underline-offset-4">
          Running and past updates
        </Link>
      </header>
      <UpdatePanel status={status.data} isAdmin={isAdmin} />
      {stale && (checking > 0 || own || status.data?.everyone_run) ? (
        <p role="alert" className="mb-2 text-sm text-warning">
          {stale}, so what is shown about updates may be out of date.
        </p>
      ) : null}
      <div className="mb-4 text-xs text-muted-foreground md:mb-6">
        <div role="status">
          <p>
            {checking > 0 && !own
              ? `Checking ${checking} series…`
              : status.data?.last_checked_at
                ? `Last update: ${formatRelative(status.data.last_checked_at)}`
                : "Not checked yet"}
            {status.data && status.data.failing > 0 ? ` · ${status.data.failing} couldn't be checked` : ""}
          </p>
          {waiting > 0 ? (
            <p>
              {waiting === 1 ? "1 check waits" : `${formatNumber(waiting)} checks wait`} for a source that keeps
              failing, and will run once it works again. “Update everything” asks right away.
            </p>
          ) : null}
        </div>
        {waiting > 0 && isAdmin ? (
          <Link to="/admin/queue" className="underline underline-offset-4">
            See which source and why
          </Link>
        ) : null}
      </div>
      {feed.error ? <ErrorAlert error={feed.error} onRetry={() => void feed.refetch()} /> : null}
      {feed.isPending ? <Loading /> : null}
      {feed.data && items.length === 0 ? (
        <EmptyState icon={<BellDot />} title="No new chapters">
          New chapters of the works in your library show here.
        </EmptyState>
      ) : null}
      {/* minmax(0, 1fr): a long line truncates instead of widening the page. */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
        {groupUpdates(items).map(([day, rows]) => (
          <section key={`${day}-${rows[0]?.chapters[0]?.chapter_id}`} aria-label={day}>
            <h2 className="mb-1 text-sm font-medium text-muted-foreground">{day}</h2>
            <ul className="sm:overflow-hidden sm:rounded-xl sm:border sm:bg-card">
              {rows.map((row) => (
                <li key={row.workId} className="border-b last:border-b-0">
                  <UpdatesRow row={row} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {feed.hasNextPage ? (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" disabled={feed.isFetchingNextPage} onClick={() => void feed.fetchNextPage()}>
            {feed.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Older
          </Button>
        </div>
      ) : null}
    </>
  );
}

function DownloadState({ item }: { item: UpdateItem }) {
  if (item.download_state === "downloaded")
    return <HardDriveDownload className="size-3.5 shrink-0 text-success" aria-label="Downloaded" />;
  if (item.download_state === "queued" || item.download_state === "downloading")
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-info" aria-label="Downloading" />;
  return null;
}

function UpdatesRow({ row }: { row: UpdateRow }) {
  const queryClient = useQueryClient();
  const canDownload = useCanDownload();
  const [open, setOpen] = useState(false);
  const [first, ...more] = row.chapters as [UpdateItem, ...UpdateItem[]];
  const after = () => void queryClient.invalidateQueries({ queryKey: FEED });
  const mark = $api.useMutation("post", "/works/{work_id}/progress", {
    onSuccess: after,
    onError: (error) => toast.error(errorMessage(error)),
  });
  const download = $api.useMutation("post", "/works/{work_id}/downloads", {
    onSuccess: (result) => {
      after();
      toast.success(result.queued > 0 ? `${result.queued} queued.` : "Nothing new to download.");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const path = { params: { path: { work_id: row.workId } } };
  const unread = row.chapters.filter((c) => !c.read).map((c) => c.chapter_id);
  const toDownload = row.chapters.filter((c) => c.download_state === "none").map((c) => c.chapter_id);
  return (
    <div className="py-2 sm:px-4">
      <div className="flex items-center gap-3">
        <Link
          to="/read/$chapterId"
          params={{ chapterId: first.chapter_id }}
          aria-label={`${row.title}: ${updateLabel(first)}`}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-3 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring",
            first.read && "opacity-60",
          )}
        >
          <Cover url={row.cover} title={row.title} className="w-10 shrink-0 rounded" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{row.title}</p>
            <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              {first.new && !first.read ? (
                <>
                  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
                  <span className="sr-only">New:</span>
                </>
              ) : null}
              <span className="truncate">{updateLabel(first)}</span>
              <DownloadState item={first} />
            </p>
          </div>
        </Link>
        {canDownload && toDownload.length > 0 ? (
          <Button
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label={`Download ${row.title}: ${toDownload.length === 1 ? updateLabel(first) : `${toDownload.length} chapters`}`}
            disabled={download.isPending}
            onClick={() => download.mutate({ ...path, body: { chapter_ids: toDownload } })}
          >
            <Download aria-hidden />
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8" aria-label={`More for ${row.title}`}>
              <EllipsisVertical aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem asChild>
              <Link to="/works/$workId" params={{ workId: row.workId }}>
                The series
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={unread.length === 0}
              onSelect={() => mark.mutate({ ...path, body: { chapter_ids: unread, read: true } })}
            >
              {row.chapters.length === 1 ? "Mark as read" : "Mark these as read"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {more.length > 0 ? (
        <>
          {open ? (
            <ul className="mt-1 ml-[3.25rem] grid gap-0.5" aria-label={`More new chapters of ${row.title}`}>
              {more.map((item) => (
                <li key={item.chapter_id}>
                  <Link
                    to="/read/$chapterId"
                    params={{ chapterId: item.chapter_id }}
                    className={cn(
                      "flex min-w-0 items-center gap-1.5 rounded py-1 text-sm hover:underline",
                      item.read && "text-muted-foreground opacity-60",
                    )}
                  >
                    <span className="truncate">{updateLabel(item)}</span>
                    <DownloadState item={item} />
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
          <Button
            variant="link"
            size="sm"
            className="ml-[3.25rem] h-auto px-0 py-1 text-xs"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
            {open ? "Show fewer" : `Show ${more.length} more ${more.length === 1 ? "chapter" : "chapters"}`}
          </Button>
        </>
      ) : null}
    </div>
  );
}
