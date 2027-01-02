// SPDX-License-Identifier: GPL-3.0-or-later

import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { CSRF_COOKIE, readCookie } from "./client";
import { ApiError, NETWORK_ERROR } from "./errors";
import { markPlaces, signedIn } from "./places";

/**
 * Server errors that won't fix themselves in the next few seconds: retrying only keeps people
 * waiting for the same answer (a source that failed, a key the metadata service rejected).
 * They're shown at once, with Retry.
 */
const FINAL = new Set(["source_failed", "meta_key_rejected"]);

/**
 * `meta_unavailable` that took this long means the metadata service is too slow (the server waits
 * 30 s for it), and repeating it only triples the wait. One that fails sooner may be a short
 * outage, so it is repeated. A connection the server gives up on at its own 5 s limit takes just
 * over this, so it counts as slow.
 */
const SLOW_MS = 5_000;

/** Retries only what may succeed on its own: network failures and 5xx, at most twice. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  if (!(error instanceof ApiError)) return false;
  if (FINAL.has(error.code)) return false;
  if (error.code === "meta_unavailable" && (error.tookMs ?? 0) >= SLOW_MS) return false;
  return error.status === NETWORK_ERROR || error.status >= 500;
}

/**
 * For extras from the metadata service that a page shows only when they're there (a series'
 * description): `meta_unavailable` usually means no metadata service is connected, which asking
 * again won't change, so those queries fail at once and the page goes on without them.
 */
export function shouldRetryOptionalMeta(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.code === "meta_unavailable") return false;
  return shouldRetry(failureCount, error);
}

export interface QueryClientOptions {
  /**
   * Called for every failed query and mutation, e.g. to send a signed-out user to sign in.
   * `queryKey` is set for queries.
   */
  onError?: (error: unknown, queryKey?: readonly unknown[]) => void;
}

export function createQueryClient({ onError }: QueryClientOptions = {}): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => onError?.(error, query.queryKey) }),
    mutationCache: new MutationCache({
      onError: (error) => onError?.(error),
      // Marking chapters read or unread, from whichever page: not left to the event stream alone.
      onSuccess: (_data, variables, _context, mutation) => {
        if (mutation.options.mutationKey?.[1] !== "/works/{work_id}/progress") return;
        const { params, body } = variables as {
          params: { path: { work_id: string } };
          body: { chapter_ids: string[]; read: boolean };
        };
        markPlaces(client, params.path.work_id, body.chapter_ids, body.read);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: shouldRetry,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  // The session the user was asked for in: it may be another by the time of the answer.
  let askedIn: string | undefined;
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryKey[1] !== "/me") return;
    if (event.action.type === "fetch") askedIn = readCookie(CSRF_COOKIE);
    else if (event.action.type === "success" && !event.action.manual) signedIn(client, askedIn);
  });
  return client;
}
