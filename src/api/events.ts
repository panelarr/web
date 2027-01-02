// SPDX-License-Identifier: GPL-3.0-or-later

import type { Query, QueryClient } from "@tanstack/react-query";
import type { LibraryEntry } from "@/features/catalog/library-index";
import { LIBRARY_INDEX_KEY } from "@/features/catalog/library-index";
import { applyRunEvent } from "@/features/updates/run-events";
import { api } from "./client";
import type {
  EventMap,
  EventType,
  ImportProgressEvent,
  PluginEvent,
  TaskEvent,
  UpdateRunEvent,
  WorkEvent,
  WorkJoinedEvent,
} from "./event-types";
import { LibraryRefresh } from "./library-refresh";
import { refreshFileList, refreshPageLists } from "./page-lists";
import { joinedPlaces, sendWaiting, syncedPlace } from "./places";

/**
 * Which cached queries each server event makes stale: API path prefixes (the second part of
 * an openapi-react-query key) or other query keys' first part.
 */
export const INVALIDATIONS: Partial<Record<EventType, readonly string[]>> = {
  "job.started": ["/jobs", "/job-runs"],
  "job.done": ["/jobs", "/job-runs"],
  "job.failed": ["/jobs", "/job-runs"],
  "task.queued": ["/tasks", "/queue", "/downloads"],
  "task.started": ["/tasks", "/queue", "/downloads"],
  "task.updated": ["/tasks", "/queue", "/downloads", "/system/joins"],
  // A match may have been made, or left for an admin, too.
  // The history page's pages have a key of their own ("history") and show titles.
  "work.updated": ["/works", "/library", "history", "/system/joins", "/system/entry-matches"],
  "library.changed": ["/library", "library-index", "/catalog"],
  // Two works became one: everything that shows either of them.
  "work.joined": [
    "/works",
    "/library",
    "library-index",
    "/catalog",
    "/downloads",
    "/me/history",
    "history",
    "/me/imports",
    "/system/joins",
    "/system/entry-matches",
  ],
  "chapters.new": ["/works", "/library"],
  "chapter.downloaded": ["/works", "/downloads", "/chapters"],
  "progress.synced": ["/works", "/me/history", "history", "/chapters"],
  "bookmarks.changed": ["/works", "/library"],
  "library_views.changed": ["/me/library-views"],
  // The import, its series and the list: outcomes and package hints are known now.
  "import.finished": ["/me/imports"],
};

/**
 * Events that change what the library shows of a work (its unread, new, downloaded and bookmark
 * counts, and what views filter and sort by), and that can come many at a time. The library is
 * read again through `LibraryRefresh`, not at each. The two above that read it at once,
 * `library.changed` and `work.joined`, are about which works it holds and come singly.
 */
const LIBRARY_EVENTS: ReadonlySet<string> = new Set<EventType>([
  "work.updated",
  "chapters.new",
  "chapter.downloaded",
  "progress.synced",
  "bookmarks.changed",
  // An import writes reading too, and has no `progress.synced` of its own.
  "import.finished",
]);

/**
 * Events that make one thing's queries stale rather than everything under a path. Repeats of
 * the same key before the batch runs refetch once.
 */
export const TARGETED: Partial<
  Record<EventType, (data: never) => { key: string; matches: (query: Query) => boolean }>
> = {
  // After every check of a plugin (several follow a settings save): the plugin, the plugins
  // list and the sources lists. Not its settings, which would reset a form being edited, nor
  // its packages: a store's list is big (a megabyte or so) and is reloaded only when a package
  // changes or on request.
  "plugin.health": (event: PluginEvent) => ({
    key: `plugin:${event.plugin_id}`,
    matches: (query) => {
      const path = keyPath(query);
      if (path === "/plugins" || path === "/sources" || path === "/search/sources") return true;
      return path === "/plugins/{plugin_id}" && pathParam(query, "plugin_id") === event.plugin_id;
    },
  }),
};

/**
 * Events applied to cached data in place instead of refetching: progress arrives many times
 * a second, and refetching lists that often would swamp the server.
 */
export const PATCHES: Partial<Record<EventType, (client: QueryClient, data: never) => void>> = {
  "task.progress": (client, task: TaskEvent) => {
    const patch = <T extends { id: string }>(item: T): T =>
      item.id === task.id ? { ...item, state: task.state, attempts: task.attempts, progress: task.progress } : item;
    client.setQueriesData<TaskPage | Paged<TaskPage>>({ predicate: (q) => keyPath(q) === "/tasks" }, (old) =>
      mapPages(old, (page) => (page.tasks ? { ...page, tasks: page.tasks.map(patch) } : page)),
    );
    client.setQueriesData<{ id: string }>({ predicate: (q) => keyPath(q) === "/tasks/{task_id}" }, (old) =>
      old?.id === task.id ? patch(old) : old,
    );
    // Downloads are tasks too: { items: [{ task }] }.
    client.setQueriesData<DownloadPage | Paged<DownloadPage>>(
      { predicate: (q) => keyPath(q) === "/downloads" },
      (old) =>
        mapPages(old, (page) =>
          page.items ? { ...page, items: page.items.map((item) => ({ ...item, task: patch(item.task) })) } : page,
        ),
    );
  },
  "updates.run": (client, event: UpdateRunEvent) => applyRunEvent(client, event),
  // The server says this after it chose a work's copies again, whoever changed what and where.
  "work.updated": (client, event: WorkEvent) => refreshPageLists(client, event.work_id),
  // A chapter's file may have been replaced: the server says no more than this then.
  "chapter.downloaded": (client, event: WorkEvent) => refreshFileList(client, event.chapter_id),
  // A kept page list says where the chapter was read up to when it was asked for.
  "progress.synced": (client, event: WorkEvent & { chapter_id?: string; page?: number; completed?: boolean }) =>
    syncedPlace(client, event),
  // Page lists are kept (see MANUAL) and name their work. Those nothing shows are moved to the
  // work that stayed here; the open reader moves its own once it has what that work needs
  // (features/reader/follow-join.ts).
  "work.joined": (client, event: WorkJoinedEvent) => {
    client.setQueriesData<{ work_id: string }>(
      { predicate: (q) => keyPath(q) === "/chapters/{chapter_id}/pages" && q.getObserversCount() === 0 },
      (old) => (old?.work_id === event.work_id ? { ...old, work_id: event.into } : old),
    );
    joinedPlaces(client, event.work_id, event.into);
  },
  // An import's progress moves on in place; its outcomes come with `import.finished`.
  "import.progress": (client, event: ImportProgressEvent) => {
    const patch = <T extends ImportLike>(item: T): T =>
      item.id === event.import_id ? { ...item, progress: { done: event.done, total: event.total } } : item;
    client.setQueriesData<ImportLike>({ predicate: (q) => keyPath(q) === "/me/imports/{id}" }, (old) =>
      old ? patch(old) : old,
    );
    client.setQueriesData<{ imports?: ImportLike[] }>({ predicate: (q) => keyPath(q) === "/me/imports" }, (old) =>
      old?.imports ? { ...old, imports: old.imports.map(patch) } : old,
    );
  },
  // The health shows at once; the refetch (TARGETED) brings the rest.
  "plugin.health": (client, event: PluginEvent) => {
    const patch = (plugin: PluginHealth): PluginHealth => {
      if (plugin.id !== event.plugin_id) return plugin;
      const { health_message: _, ...rest } = plugin;
      return {
        ...rest,
        health: event.health,
        ...(event.health_message ? { health_message: event.health_message } : {}),
      };
    };
    client.setQueriesData<PluginHealth>({ predicate: (q) => keyPath(q) === "/plugins/{plugin_id}" }, (old) =>
      old ? patch(old) : old,
    );
    client.setQueriesData<{ plugins?: PluginHealth[] }>({ predicate: (q) => keyPath(q) === "/plugins" }, (old) =>
      old?.plugins ? { ...old, plugins: old.plugins.map(patch) } : old,
    );
  },
};

interface PluginHealth {
  id: string;
  health: string;
  health_message?: string;
}
interface ImportLike {
  id: string;
  progress: { done: number; total: number };
}
interface DownloadPage {
  items?: Array<{ task: { id: string } }>;
}
interface TaskPage {
  tasks?: Array<{ id: string }>;
}
interface Paged<T> {
  pages: T[];
  pageParams: unknown[];
}

/** Applies `fn` to a list response, or to every page of an infinite one. */
function mapPages<T extends object>(old: T | Paged<T> | undefined, fn: (page: T) => T): T | Paged<T> | undefined {
  if (!old) return old;
  if ("pages" in old && Array.isArray(old.pages)) return { ...old, pages: old.pages.map(fn) };
  return fn(old as T);
}

export type EventListener<T extends EventType> = (data: EventMap[T], type: T) => void;

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** Invalidations are batched: a burst of events refetches once. */
const BATCH_MS = 500;
const SESSION_CHECK = ["session-check"] as const;

/**
 * Queries that only reload when asked (`meta: { manual: true }`): big lists such as a store's
 * packages, which events and reconnects leave alone.
 */
export const MANUAL = { manual: true } as const;

function isManual(query: Query): boolean {
  return query.meta?.manual === true;
}

function keyPath(query: Query): string | undefined {
  const [first, second] = query.queryKey;
  return typeof second === "string" ? second : typeof first === "string" ? first : undefined;
}

/** A path parameter of an openapi-react-query key: [method, path, { params: { path } }]. */
function pathParam(query: Query, name: string): unknown {
  const init = query.queryKey[2] as { params?: { path?: Record<string, unknown> } } | undefined;
  return init?.params?.path?.[name];
}

/**
 * The one connection to the server's event stream. Events invalidate or patch cached
 * queries, and components can listen for an event's data (e.g. live progress). The server
 * doesn't replay events, so after a reconnect every active query refetches.
 */
export class EventStream {
  private source: EventSource | undefined;
  private connectedBefore = false;
  private retryMs = MIN_RETRY_MS;
  /** The chapter last read and whether it was finished, from `progress.synced`. */
  private lastRead: string | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly library: LibraryRefresh;
  private readonly pending = new Set<string>();
  private readonly pendingTargets = new Map<string, (query: Query) => boolean>();
  private readonly listeners = new Map<string, Set<EventListener<EventType>>>();
  private readonly registered = new Set<string>();

  constructor(
    private readonly queryClient: QueryClient,
    private readonly url: string = new URL("api/v1/events", document.baseURI).href,
  ) {
    this.library = new LibraryRefresh(queryClient);
  }

  start(): void {
    if (this.source || typeof EventSource === "undefined") return;
    document.addEventListener("visibilitychange", this.onVisibility);
    const source = new EventSource(this.url, { withCredentials: true });
    this.source = source;
    this.registered.clear();
    source.addEventListener("ready", () => this.onReady());
    const types = new Set<string>([
      ...Object.keys(INVALIDATIONS),
      ...Object.keys(TARGETED),
      ...Object.keys(PATCHES),
      ...this.listeners.keys(),
    ]);
    for (const type of types) this.register(type);
    source.onerror = () => {
      // The browser reconnects by itself unless the server refused the stream (an HTTP
      // error, e.g. signed out): then find out why, back off and try again.
      if (source.readyState !== EventSource.CLOSED) return;
      this.scheduleRetry();
      this.checkSession();
    };
  }

  stop(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.batchTimer);
    this.retryTimer = undefined;
    this.batchTimer = undefined;
    this.pending.clear();
    this.pendingTargets.clear();
    this.source?.close();
    this.source = undefined;
    this.connectedBefore = false;
    this.retryMs = MIN_RETRY_MS;
    this.lastRead = undefined;
    this.library.stop();
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  /** The library page is on screen until the returned function is called. */
  showLibrary(): () => void {
    return this.library.show();
  }

  private readonly onVisibility = () => {
    if (document.visibilityState !== "hidden") this.library.visible();
  };

  /** Not for a work that the library, as last read, doesn't hold. */
  private inLibrary(workId: string | undefined): boolean {
    const state = this.queryClient.getQueryState<LibraryEntry[]>(LIBRARY_INDEX_KEY);
    const upToDate = state && !state.isInvalidated && state.fetchStatus === "idle" && Array.isArray(state.data);
    return workId === undefined || !upToDate || state.data?.some((entry) => entry.work.id === workId) === true;
  }

  /**
   * Whether progress changed what the library shows: a chapter opened, finished or marked.
   * Reading on within one comes every few seconds, and the whole library isn't read for that.
   */
  private readingMoved({ chapter_id, completed }: Partial<EventMap["progress.synced"]>): boolean {
    const read = chapter_id === undefined ? undefined : `${chapter_id}:${completed}`;
    const moved = read === undefined || read !== this.lastRead;
    this.lastRead = read;
    return moved;
  }

  /** Calls `listener` for every event of `type`. Returns the unsubscribe function. */
  subscribe<T extends EventType>(type: T, listener: EventListener<T>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as EventListener<EventType>);
    this.register(type);
    return () => set.delete(listener as EventListener<EventType>);
  }

  /** Handles one event; public so tests can feed events without a stream. */
  dispatch(type: string, raw: string): void {
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // Not JSON: hand over the text.
    }
    PATCHES[type as EventType]?.(this.queryClient, data as never);
    for (const prefix of INVALIDATIONS[type as EventType] ?? []) this.pending.add(prefix);
    if (
      LIBRARY_EVENTS.has(type) &&
      this.inLibrary((data as Partial<WorkEvent> | null)?.work_id) &&
      (type !== "progress.synced" || this.readingMoved(data as EventMap["progress.synced"]))
    ) {
      this.library.mark();
    }
    const target = TARGETED[type as EventType]?.(data as never);
    if (target) this.pendingTargets.set(target.key, target.matches);
    if ((this.pending.size > 0 || this.pendingTargets.size > 0) && this.batchTimer === undefined) {
      this.batchTimer = setTimeout(() => this.flush(), BATCH_MS);
    }
    for (const listener of this.listeners.get(type) ?? []) listener(data as never, type as EventType);
  }

  /** Runs the batched invalidations now. */
  flush(): void {
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    const prefixes = [...this.pending];
    const targets = [...this.pendingTargets.values()];
    this.pending.clear();
    this.pendingTargets.clear();
    if (prefixes.length === 0 && targets.length === 0) return;
    void this.queryClient.invalidateQueries({
      predicate: (query) => {
        if (isManual(query)) return false;
        const path = keyPath(query);
        if (path !== undefined && prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
          return true;
        }
        return targets.some((matches) => matches(query));
      },
    });
  }

  private onReady(): void {
    this.retryMs = MIN_RETRY_MS;
    if (this.connectedBefore) {
      void this.queryClient.invalidateQueries({ type: "active", predicate: (query) => !isManual(query) });
      // A change of source may be among what was missed.
      refreshPageLists(this.queryClient);
      // Out of date wherever it isn't shown, too.
      void this.queryClient.invalidateQueries({
        queryKey: LIBRARY_INDEX_KEY,
        type: "inactive",
        refetchType: "none",
      });
      this.lastRead = undefined;
    }
    this.connectedBefore = true;
    // Reading that couldn't be saved while the connection was lost.
    sendWaiting(this.queryClient);
  }

  private register(type: string): void {
    if (this.registered.has(type) || !this.source) return;
    this.registered.add(type);
    this.source.addEventListener(type, (event) => this.dispatch(type, (event as MessageEvent<string>).data));
  }

  /**
   * An `EventSource` doesn't say why it was refused, and the session may be over. Asks who the
   * user is, as a query so that "signed out" is handled as for any other (under its own key:
   * the handler leaves `/me` to the routes). Every other answer, or none, changes nothing.
   */
  private checkSession(): void {
    void this.queryClient
      .fetchQuery({
        queryKey: SESSION_CHECK,
        queryFn: async ({ signal }) => (await api.GET("/me", { signal })).data ?? null,
        retry: false,
        staleTime: 0,
        gcTime: 0,
      })
      .catch(() => {});
  }

  private scheduleRetry(): void {
    this.source?.close();
    this.source = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.start(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}
