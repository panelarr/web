// SPDX-License-Identifier: GPL-3.0-or-later

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Layers, Loader2, Merge, RotateCcw, Split } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { errorMessage, isApiError } from "@/api/errors";
import { NativeSelect } from "@/components/native-select";
import { EmptyState, ErrorAlert, Loading, PageHeader } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { formatDateTime, formatNumber } from "@/lib/format";
import { AutomaticDialog, JoinDialog, JoinSafeDialog, pairs, refreshJoins } from "./dialogs";
import { JOIN_STATES, type JoinState, type JoinsSearch } from "./joins-search";
import { problemText, reasonText } from "./reasons";
import { type Join, Sides } from "./sides";

const PAGE_SIZE = 10;
/** While pairs wait, the list is read again this often, in case an event is missed. */
const WAITING_MS = 5_000;

const STATE_LABELS: Record<JoinState, string> = {
  open: "To decide",
  safe: "Safe to join",
  held: "Need a look",
  queued: "Waiting",
  apart: "Kept apart",
  joined: "Joined",
};

const EMPTY: Record<JoinState, string> = {
  open: "No title in the library has become one with another.",
  safe: "No pair is safe to join right now.",
  held: "No pair needs a closer look.",
  queued: "Nothing is waiting to be joined.",
  apart: "No two titles are kept apart.",
  joined: "Nothing has been joined yet.",
};

/** Titles the library has twice since their catalogue entries became one: compare, join or keep apart. */
export function JoinsPanel({ search, onSearch }: { search: JoinsSearch; onSearch: (change: JoinsSearch) => void }) {
  const state: JoinState = search.state ?? "open";
  const list = useInfiniteQuery({
    queryKey: ["get", "/system/joins", { state }],
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET("/system/joins", {
        params: { query: { state, page_size: PAGE_SIZE, ...(pageParam ? { page_token: pageParam } : {}) } },
      });
      if (!data) throw new Error("The server answered without data.");
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_page_token || undefined,
    refetchInterval: (query) => ((query.state.data?.pages[0]?.counts.queued ?? 0) > 0 ? WAITING_MS : false),
  });
  const first = list.data?.pages[0];
  const counts = first?.counts;
  const joins = list.data?.pages.flatMap((page) => page.joins) ?? [];
  const [asking, setAsking] = useState<Join>();
  const [all, setAll] = useState<{ count: number; asOf: string }>();
  // The task asked for here stays shown after its pairs left the list, so a failure is seen.
  const [asked, setAsked] = useState<string>();
  const tasks = [...new Set([asked, ...joins.map((j) => j.task_id)].filter((id): id is string => !!id))];
  const queued = (taskId: string | undefined) => {
    setAsking(undefined);
    setAll(undefined);
    setAsked(taskId);
  };
  const total = (s: JoinState) => {
    if (!counts) return undefined;
    return s === "open" ? counts.safe + counts.held + counts.queued : counts[s];
  };
  return (
    <div className="grid gap-4">
      <PageHeader
        level={2}
        title="Titles that became one"
        description={
          <>
            Two titles in the library whose catalogue entries were merged: joining makes them one title. Catalogue
            entries themselves are merged under{" "}
            <Link to="/admin/metadata" search={{ tab: "duplicates" }} className="underline underline-offset-4">
              Duplicates
            </Link>
            .
          </>
        }
      />
      <AutomaticSetting />
      {tasks.map((id) => (
        <JoinTask key={id} taskId={id} />
      ))}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-52">
          <NativeSelect
            aria-label="Show"
            value={state}
            onChange={(e) =>
              onSearch({ state: e.target.value === "open" ? undefined : (e.target.value as JoinsSearch["state"]) })
            }
          >
            {JOIN_STATES.map((s) => (
              <option key={s} value={s}>
                {STATE_LABELS[s]}
                {total(s) === undefined ? "" : ` (${formatNumber(total(s) ?? 0)})`}
              </option>
            ))}
          </NativeSelect>
        </div>
        {first && first.counts.safe > 0 ? (
          <Button onClick={() => setAll({ count: first.counts.safe, asOf: first.as_of })}>
            <Merge aria-hidden />
            Join all safe ({formatNumber(first.counts.safe)})
          </Button>
        ) : null}
      </div>
      {list.error ? <ErrorAlert error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.isPending ? <Loading /> : null}
      {first && joins.length === 0 ? (
        <EmptyState icon={<Layers />} title="Nothing here">
          {EMPTY[state]}
        </EmptyState>
      ) : null}
      {joins.length > 0 ? (
        <ul className="grid gap-4" aria-label="Pairs of titles">
          {joins.map((join) => (
            <li key={join.id}>
              <PairCard join={join} onJoin={() => setAsking(join)} />
            </li>
          ))}
        </ul>
      ) : null}
      {list.hasNextPage ? (
        <div className="flex justify-center">
          <Button variant="outline" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
            More pairs
          </Button>
        </div>
      ) : null}
      {asking ? <JoinDialog join={asking} onClose={() => setAsking(undefined)} onQueued={queued} /> : null}
      {all ? <JoinSafeDialog {...all} onClose={() => setAll(undefined)} onQueued={queued} /> : null}
    </div>
  );
}

function AutomaticSetting() {
  const id = useId();
  const queryClient = useQueryClient();
  const settings = $api.useQuery("get", "/system/joins/settings");
  const [asking, setAsking] = useState(false);
  const save = $api.useMutation("put", "/system/joins/settings", {
    onSuccess: (saved) => {
      setAsking(false);
      queryClient.setQueryData($api.queryOptions("get", "/system/joins/settings").queryKey, saved);
      void refreshJoins(queryClient);
      toast.success(saved.automatic ? "Safe pairs are now joined automatically." : "Joining automatically is off.");
    },
  });
  const on = settings.data?.automatic === true;
  return (
    <Card>
      <CardContent className="grid gap-2">
        <div className="flex items-start gap-3">
          <Switch
            id={id}
            checked={on}
            disabled={!settings.data || save.isPending}
            aria-describedby={`${id}-help`}
            onCheckedChange={(next) => {
              save.reset();
              if (next) setAsking(true);
              else save.mutate({ body: { automatic: false } });
            }}
            className="mt-0.5"
          />
          <div className="grid gap-1">
            <Label htmlFor={id}>Join safe pairs automatically</Label>
            <p id={`${id}-help`} className="text-sm text-muted-foreground">
              Off unless you turn it on. Turning it off stops what hasn't started.
            </p>
          </div>
        </div>
        {settings.error ? <ErrorAlert error={settings.error} onRetry={() => void settings.refetch()} /> : null}
        {save.error && !asking ? <ErrorAlert error={save.error} title="Not saved" /> : null}
      </CardContent>
      {asking ? (
        <AutomaticDialog
          onClose={() => setAsking(false)}
          onConfirm={() => save.mutate({ body: { automatic: true } })}
          pending={save.isPending}
          error={save.error}
        />
      ) : null}
    </Card>
  );
}

/** Events move a task on; asking again while it runs catches up if one is missed. */
function useTask(taskId: string | undefined) {
  return $api.useQuery(
    "get",
    "/tasks/{task_id}",
    { params: { path: { task_id: taskId ?? "" } } },
    {
      enabled: !!taskId,
      refetchInterval: (query) =>
        query.state.data?.state === "queued" || query.state.data?.state === "running" ? WAITING_MS : false,
    },
  );
}

/** A joining task: how far it is, and what went wrong. */
function JoinTask({ taskId }: { taskId: string }) {
  const task = useTask(taskId);
  const data = task.data;
  if (task.error) return <ErrorAlert error={task.error} title="The joining task didn't load" />;
  if (!data) return null;
  const done = data.progress?.done ?? 0;
  const count = data.progress?.total ?? 0;
  const text = {
    queued: "Joining is waiting to start.",
    running: count > 0 ? `Joining: ${formatNumber(done)} of ${pairs(count)}.` : "Joining.",
    succeeded: "Joining finished. Pairs it left are still listed, with the reason.",
    failed: "Joining failed.",
    cancelled: "Joining was cancelled.",
  }[data.state];
  return (
    <div className="grid gap-2 rounded-xl border bg-card px-4 py-3 text-sm" role="status">
      <p className={data.state === "failed" ? "text-destructive" : undefined}>{text}</p>
      {data.state === "running" && count > 0 ? <Progress value={(done / count) * 100} aria-label="Joined" /> : null}
      {data.last_error ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{data.last_error}</p>
      ) : null}
    </div>
  );
}

function PairCard({ join, onJoin }: { join: Join; onJoin: () => void }) {
  const queryClient = useQueryClient();
  const name = `${join.kept.title} and ${join.joined.title}`;
  const failed = (error: unknown) => {
    void refreshJoins(queryClient);
    toast.error(
      isApiError(error, "not_found")
        ? "This pair isn't listed any more. The list was read again."
        : isApiError(error, "already_joined")
          ? "These two are joined already."
          : errorMessage(error),
    );
  };
  const apart = $api.useMutation("put", "/system/joins/{join_id}/apart", {
    onSuccess: () => {
      void refreshJoins(queryClient);
      toast.success("Kept apart. You can take it back under Kept apart.");
    },
    onError: failed,
  });
  const allow = $api.useMutation("delete", "/system/joins/{join_id}/apart", {
    onSuccess: () => {
      void refreshJoins(queryClient);
      toast.success("Listed to decide again.");
    },
    onError: failed,
  });
  const params = { params: { path: { join_id: join.id } } };
  // A task that gave up leaves its pairs waiting: they can be asked for again.
  const task = useTask(join.state === "asked" ? join.task_id : undefined);
  const stalled = task.data?.state === "failed" || task.data?.state === "cancelled";
  const askable = join.state === "found" || stalled;
  const held = askable && join.reasons.length > 0;
  return (
    <Card role="article" aria-label={name}>
      <CardContent className="grid gap-4">
        <Sides join={join} />
        {join.state === "joined" ? (
          <p className="text-sm text-muted-foreground">
            Joined {join.joined_at ? formatDateTime(join.joined_at) : ""}
            {join.automatic ? " automatically" : ""}
            {join.forced ? ", in spite of the reasons against it" : ""}.
          </p>
        ) : null}
        {join.state !== "joined" && join.reasons.length > 0 ? (
          <div className="text-sm">
            <p className="font-medium">
              {held ? "Not joined with the others, because:" : "Reasons against joining them:"}
            </p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {join.reasons.map((reason) => (
                <li key={reason}>{reasonText(reason)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {join.state === "asked" ? (
          <p className={stalled ? "text-sm text-destructive" : "text-sm font-medium"}>
            {stalled
              ? "Not joined: the task that was to join it stopped."
              : `Waiting to be joined${join.automatic ? " (by the automatic setting)" : ""}.`}
          </p>
        ) : null}
        {join.problem ? <p className="text-sm text-destructive">{problemText(join.problem)}</p> : null}
        {join.state === "joined" ? null : (
          <div className="flex flex-wrap justify-end gap-2">
            {join.state === "apart" ? (
              <Button
                variant="outline"
                disabled={allow.isPending}
                onClick={() => allow.mutate(params)}
                aria-label={`Stop keeping apart: ${name}`}
              >
                <RotateCcw aria-hidden />
                Stop keeping apart
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={apart.isPending}
                onClick={() => apart.mutate(params)}
                aria-label={`Keep apart: ${name}`}
              >
                <Split aria-hidden />
                Keep apart
              </Button>
            )}
            {askable ? (
              <Button onClick={onJoin} aria-label={`${held ? "Join anyway" : "Join"}: ${name}`}>
                <Merge aria-hidden />
                {held ? "Join anyway…" : "Join…"}
              </Button>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
