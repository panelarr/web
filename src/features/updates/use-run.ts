// SPDX-License-Identifier: GPL-3.0-or-later

import {
  keepPreviousData,
  type QueryClient,
  replaceEqualDeep,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { errorMessage, isApiError, NETWORK_ERROR, networkError } from "@/api/errors";
import { keepEnd } from "./run-events";
import type { UpdateKind, UpdateRun } from "./runs";

/** A read with no answer in this long has failed: without a limit it would wait, and spin, for ever. */
export const ANSWER_LIMIT = { ms: 15_000 };

/** Why what is shown may be out of date, when the last try to read it didn't work. */
export function staleReason(query: { error: unknown; failureReason: unknown; fetchStatus: string }) {
  const { fetchStatus } = query;
  // The first try that fails counts, not only the last of its retries. Only while they go on: an
  // event clears the final error but leaves this reason, which would then never go away.
  const error = query.error ?? (fetchStatus === "fetching" ? query.failureReason : null);
  // Offline, requests are held back instead of failing.
  const unreachable =
    fetchStatus === "paused" || (isApiError(error) && [NETWORK_ERROR, 502, 504].includes(error.status));
  if (unreachable) return "Can't reach the server";
  return error ? "The server didn't say how it is going" : undefined;
}

/** One read with a time limit, ended also when the query no longer wants it. */
async function read<T>(wanted: AbortSignal, ask: (signal: AbortSignal) => Promise<{ data?: T }>): Promise<T> {
  // By hand: AbortSignal.any is newer than some browsers the app is built for.
  const ended = new AbortController();
  const timer = setTimeout(() => ended.abort(new DOMException("No answer.", "TimeoutError")), ANSWER_LIMIT.ms);
  wanted.addEventListener("abort", () => ended.abort(wanted.reason));
  try {
    const { data } = await ask(ended.signal);
    if (!data) throw new Error("The server answered without data.");
    return data;
  } catch (error) {
    // The time ran out, or the connection was lost, with the answer half read: the client only
    // turns what happens before an answer starts into "no answer".
    const cut = error instanceof TypeError || (error as Error | undefined)?.name === "TimeoutError";
    throw cut ? networkError(error) : error;
  } finally {
    clearTimeout(timer);
  }
}

export const statusOptions = () => ({
  ...$api.queryOptions("get", "/me/updates/status"),
  queryFn: ({ signal }: { signal: AbortSignal }) => read(signal, (signal) => api.GET("/me/updates/status", { signal })),
});

export const runOptions = (id: string) => ({
  ...$api.queryOptions("get", "/updates/runs/{run_id}", { params: { path: { run_id: id } } }),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    read(signal, (signal) => api.GET("/updates/runs/{run_id}", { params: { path: { run_id: id } }, signal })),
});

/**
 * One run, followed: `updates.run` events move it, and it is asked for now and then in case
 * they don't arrive.
 */
export function useRun(id: string, initial?: UpdateRun) {
  return useQuery({
    ...runOptions(id),
    ...(initial ? { initialData: initial, initialDataUpdatedAt: 0 } : {}),
    placeholderData: keepPreviousData,
    structuralSharing: (old, next) => replaceEqualDeep(old, keepEnd(old as UpdateRun | undefined, next as UpdateRun)),
    refetchInterval: (query) => {
      const run = query.state.data;
      if (run?.state === "running") return 5_000;
      return run && run.counts.waiting > 0 ? 30_000 : false;
    },
  });
}

/** After a run started or ended: what shows runs reads them again. */
export function refreshRuns(client: QueryClient) {
  void client.invalidateQueries({ queryKey: statusOptions().queryKey });
  void client.invalidateQueries({ queryKey: ["update-runs"] });
}

/**
 * Starts an update of the caller's own library, or of everyone's. One that is already going on
 * isn't an error: `onStarted` gets that one.
 */
export function useStartUpdate(everyone: boolean, onStarted: (runId: string | undefined, already: boolean) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (kind: UpdateKind) => {
      try {
        if (everyone) {
          const { data } = await api.POST("/updates/runs", { body: { kind } });
          return { id: data?.id, queued: data?.counts.total ?? 0, already: false };
        }
        const { data } = await api.POST("/me/updates/refresh", { body: { kind } });
        return { id: data?.run_id, queued: data?.queued ?? 0, already: false };
      } catch (error) {
        if (!isApiError(error, "already_running")) throw error;
        return { id: error.problem?.current_run_id, queued: 0, already: true };
      }
    },
    onSuccess: ({ id, queued, already }, kind) => {
      refreshRuns(client);
      if (!already && queued === 0) {
        toast.info(
          kind === "reading"
            ? "Nothing to check: no series matches what counts as being read."
            : "Nothing to check: add works to a library first.",
        );
      }
      onStarted(id, already);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

export function useCancelRun(id: string) {
  const client = useQueryClient();
  const settle = () => {
    refreshRuns(client);
    void client.invalidateQueries({ queryKey: runOptions(id).queryKey });
  };
  return $api.useMutation("post", "/updates/runs/{run_id}/cancel", {
    onSuccess: (run) => {
      client.setQueryData(runOptions(id).queryKey, run);
      settle();
    },
    onError: (error) => {
      // It ended first: show how.
      if (!isApiError(error, "not_running")) toast.error(errorMessage(error));
      settle();
    },
  });
}
