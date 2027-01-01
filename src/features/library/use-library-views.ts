// SPDX-License-Identifier: GPL-3.0-or-later

import { type QueryClient, replaceEqualDeep, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { errorMessage, isApiError, NETWORK_ERROR } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import type { SavedView, ViewDefinition } from "./library-view";

type ViewList = components["schemas"]["LibraryViewList"];

/** How long the sheet waits after the last change before saving the view. */
export const SAVE_DELAY_MS = 500;

/** How long a save may go unanswered before it counts as failed. */
export const SAVE_TIMEOUT_MS = 15_000;

/** Longest name the server takes. */
export const MAX_VIEW_NAME = 60;

const listOptions = () => $api.queryOptions("get", "/me/library-views");

/**
 * The user's saved library views, in their order. Changes show at once and are rolled back
 * when the server refuses them; `library_views.changed` (from other devices too) refetches.
 * Definitions edited in the sheet are saved after a short pause and win over the server's
 * copy until then, so a refetch in between doesn't undo what the user just did.
 */
export function useLibraryViews() {
  const queryClient = useQueryClient();
  const options = listOptions();
  const query = useQuery(options);
  const { queryKey } = options;

  const subscribe = useCallback((changed: () => void) => queryClient.getQueryCache().subscribe(changed), [queryClient]);
  const unsaved = useSyncExternalStore(subscribe, () => queryClient.getQueryData<UnsavedViews>(UNSAVED));

  // Leaving the page doesn't wait out the pause: what was changed is saved now.
  useEffect(() => () => saveWaiting(queryClient), [queryClient]);

  useEffect(() => {
    for (const view of query.data?.views ?? []) restoreNewest(queryClient, view as SavedView);
  }, [query.data, queryClient]);

  const edit = useCallback(
    (id: string, definition: ViewDefinition) => {
      keep(queryClient, id, { definition });
      const waiting = timersOf(queryClient);
      clearTimeout(waiting.get(id));
      waiting.set(
        id,
        setTimeout(() => {
          waiting.delete(id);
          saveDefinition(queryClient, id, definition);
        }, SAVE_DELAY_MS),
      );
    },
    [queryClient],
  );

  const views = useMemo(
    () =>
      query.data?.views.map((view) => {
        const definition = unsaved?.[view.id]?.definition;
        return definition ? { ...view, definition } : view;
      }),
    [query.data, unsaved],
  ) as SavedView[] | undefined;

  /** A change applied to the cached list at once, put back when the server refuses it. */
  const optimistic = <V, R>(apply: (views: SavedView[], vars: V) => SavedView[], call: (vars: V) => Promise<R>) => ({
    mutationFn: call,
    onMutate: async (vars: V) => {
      await queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<ViewList>(queryKey);
      if (before) queryClient.setQueryData<ViewList>(queryKey, { views: apply(before.views, vars) });
      return { before };
    },
    onError: (_error: unknown, _vars: V, context: { before: ViewList | undefined } | undefined) => {
      if (context?.before) queryClient.setQueryData(queryKey, context.before);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  const create = useMutation({
    mutationFn: async (body: components["schemas"]["CreateLibraryViewRequest"]) => {
      const { data } = await api.POST("/me/library-views", { body });
      return data as SavedView;
    },
    onSuccess: (view) => {
      queryClient.setQueryData<ViewList>(queryKey, (old) => ({
        views: [
          ...(old?.views ?? [])
            .map((v) => (view.default ? { ...v, default: false } : v))
            .filter((v) => v.id !== view.id),
          view,
        ],
      }));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  const rename = useMutation(
    optimistic(
      (list, { id, name }: { id: string; name: string }) => list.map((v) => (v.id === id ? { ...v, name } : v)),
      ({ id, name }) => api.PATCH("/me/library-views/{id}", { params: { path: { id } }, body: { name } }),
    ),
  );

  const makeDefault = useMutation(
    optimistic(
      (list, id: string) => list.map((v) => ({ ...v, default: v.id === id })),
      (id) => api.PATCH("/me/library-views/{id}", { params: { path: { id } }, body: { default: true } }),
    ),
  );

  const remove = useMutation(
    optimistic(
      (list, id: string) => {
        const gone = list.find((v) => v.id === id);
        const rest = list.filter((v) => v.id !== id).map((v, position) => ({ ...v, position }));
        // As the server does: the default passes to the first remaining view.
        return gone?.default ? rest.map((v, i) => ({ ...v, default: i === 0 })) : rest;
      },
      (id) => api.DELETE("/me/library-views/{id}", { params: { path: { id } } }),
    ),
  );

  const reorder = useMutation(
    optimistic(
      (list, ids: string[]) =>
        ids.flatMap((id, position) => {
          const view = list.find((v) => v.id === id);
          return view ? [{ ...view, position }] : [];
        }),
      (ids) => api.PUT("/me/library-views/order", { body: { ids } }),
    ),
  );

  return { query, views, edit, create, rename, makeDefault, remove, reorder };
}

export type LibraryViews = ReturnType<typeof useLibraryViews>;

/** What isn't saved of one view. */
interface Unsaved {
  /** The newest change, until its save ends. */
  definition?: ViewDefinition | undefined;
  /** Sent and never answered: the server may still save these, even after a newer one. */
  unanswered?: ViewDefinition[] | undefined;
  /** What was saved since. */
  saved?: ViewDefinition | undefined;
}

type UnsavedViews = Readonly<Record<string, Unsaved>>;

/**
 * Where that is kept, by view ID: in the query cache, so it is still there on coming back to
 * the library, and is dropped with everything else on signing out or in.
 */
const UNSAVED = ["library-view-saves"] as const;

const unsavedOf = (queryClient: QueryClient, id: string) => queryClient.getQueryData<UnsavedViews>(UNSAVED)?.[id];

function keep(queryClient: QueryClient, id: string, change: Unsaved) {
  // Never collected while the app is open, and kept as the very objects given: a save is
  // recognised by its definition.
  queryClient.setQueryDefaults(UNSAVED, { gcTime: Number.POSITIVE_INFINITY, structuralSharing: false });
  queryClient.setQueryData<UnsavedViews>(UNSAVED, (all) => ({ ...all, [id]: { ...all?.[id], ...change } }));
}

/** Changes still in their pause, and the last save started, of each view. */
const timers = new WeakMap<QueryClient, Map<string, ReturnType<typeof setTimeout>>>();
const saving = new WeakMap<QueryClient, Map<string, Promise<void>>>();

function mapOf<T>(maps: WeakMap<QueryClient, Map<string, T>>, queryClient: QueryClient): Map<string, T> {
  const map = maps.get(queryClient) ?? new Map<string, T>();
  maps.set(queryClient, map);
  return map;
}

const timersOf = (queryClient: QueryClient) => mapOf(timers, queryClient);

function saveWaiting(queryClient: QueryClient) {
  const waiting = timersOf(queryClient);
  for (const [id, timer] of waiting) {
    clearTimeout(timer);
    const definition = unsavedOf(queryClient, id)?.definition;
    if (definition) saveDefinition(queryClient, id, definition);
  }
  waiting.clear();
}

/**
 * Saves a view's definition after the save of it already on its way: sent side by side, an
 * older one could reach the server last and undo a newer change.
 */
function saveDefinition(queryClient: QueryClient, id: string, definition: ViewDefinition) {
  const saves = mapOf(saving, queryClient);
  const before = saves.get(id) ?? Promise.resolve();
  saves.set(
    id,
    before.then(() => sendDefinition(queryClient, id, definition)),
  );
}

/** Never rejects: a failure is told here, as the page that made the change may be gone. */
async function sendDefinition(queryClient: QueryClient, id: string, definition: ViewDefinition) {
  // Only the newest change is sent. One that was replaced while it waited, or dropped by
  // signing out, is left.
  if (unsavedOf(queryClient, id)?.definition !== definition) return;
  /** After the request: nothing is left to do if the cache was cleared meanwhile. */
  const settle = () => {
    const now = unsavedOf(queryClient, id);
    // A newer change is still to be saved: it stays.
    if (now?.definition === definition) keep(queryClient, id, { definition: undefined });
    return now;
  };
  const { queryKey } = listOptions();
  // A condition that hasn't changed is left out, which keeps it: sent along, one that no
  // longer works would have the server refuse every other change to the view.
  const stored = queryClient.getQueryData<ViewList>(queryKey)?.views.find((v) => v.id === id)?.definition;
  const { expression, ...rest } = definition;
  const body = (expression ?? "") === (stored?.expression ?? "") ? rest : definition;
  try {
    const { data } = await api.PATCH("/me/library-views/{id}", {
      params: { path: { id } },
      body: { definition: body },
      // Without a limit, a request that is never answered would hold back every later one.
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    });
    if (data) {
      queryClient.setQueryData<ViewList>(queryKey, (old) =>
        old ? { views: old.views.map((v) => (v.id === id ? data : v)) } : old,
      );
    }
    if (settle()?.unanswered) keep(queryClient, id, { saved: definition });
  } catch (error) {
    const now = settle();
    if (!now) return;
    if (!isApiError(error) || error.status === NETWORK_ERROR) {
      keep(queryClient, id, { unanswered: [...(now.unanswered ?? []), definition], saved: undefined });
    }
    toast.error(`The view wasn't saved: ${errorMessage(error)}`);
    // Back to what the server has.
    void queryClient.invalidateQueries({ queryKey });
  }
}

/**
 * An unanswered save the server applied only after a newer one: the newer one is sent again.
 * Any other definition there (another device's) is left as it is.
 */
function restoreNewest(queryClient: QueryClient, view: SavedView) {
  const { definition, unanswered, saved } = unsavedOf(queryClient, view.id) ?? {};
  if (definition || !saved || !unanswered) return;
  const same = (a: ViewDefinition) => {
    // A removed condition is "" here and absent at the server.
    const { expression, ...rest } = a;
    const kept = expression ? a : rest;
    return replaceEqualDeep(kept, view.definition) === kept;
  };
  if (same(saved) || !unanswered.some(same)) return;
  // A request arrives once: the same definition again is someone's own doing.
  const left = unanswered.filter((a) => !same(a));
  keep(queryClient, view.id, { definition: saved, saved: undefined, unanswered: left.length > 0 ? left : undefined });
  saveDefinition(queryClient, view.id, saved);
}

/**
 * A name for a copy of a view that none of `taken` has (ignoring case, as the server does):
 * "Name copy", then "Name copy 2", … within the server's length limit.
 */
export function copyName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((n) => n.trim().toLowerCase()));
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? " copy" : ` copy ${i}`;
    const candidate = `${name.slice(0, MAX_VIEW_NAME - suffix.length).trimEnd()}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
