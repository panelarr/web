// SPDX-License-Identifier: GPL-3.0-or-later

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { api } from "@/api/client";
import { errorMessage, isApiError } from "@/api/errors";
import type { ImportItem } from "./imports";

// The answers to an import's titles that the server may not have yet. They live outside the
// page (in the query cache, so signing out drops them): switching tabs or leaving keeps them,
// a save in flight goes on, and a reload warns while any of them isn't saved.

/** The most choices one `items/resolve` call takes. */
const MAX_CHOICES = 100;

/** A catalogue entry, or none to skip the title. */
export interface Choice {
  entryId?: string | undefined;
}

export interface Pick {
  title: string;
  want: Choice;
  /** What the server has for the title; undefined while it's unanswered. */
  had: Choice | undefined;
  status: "picked" | "saving" | "saved" | "failed";
  error?: string | undefined;
  /** When the server took it: rows read after that are newer than the answer. */
  savedAt?: number | undefined;
}

/** What the server has for a row: an entry, skipped, or nothing yet. */
export function choiceOf(row: ImportItem): Choice | undefined {
  if (row.result === "skipped") return {};
  const matched = row.outcome === "ready" || row.outcome === "in_library" || row.outcome === "source_missing";
  return !row.result && matched && row.entry_id ? { entryId: row.entry_id } : undefined;
}

/** The picked answers as `items/resolve` takes them, a call's worth at a time. */
export function choiceBatches(chosen: ReadonlyArray<[number, Choice]>) {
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

/** Why one choice was refused, in the words the page uses elsewhere. */
function refusal(code: string | undefined, message: string | undefined): string {
  if (code === "import_preview_unfinished") {
    return "Matching stopped before it was done: preview the list again, then choose.";
  }
  return message || "That choice was refused.";
}

/**
 * Makes the server's choice for one title `want`. A title that has an entry takes another only
 * after it was skipped; if the new one is refused, `restore` puts the old one back (only for an
 * import that isn't applied, where choosing adds nothing yet). `left` is what the server has
 * afterwards.
 */
export async function changeChoice(
  importId: string,
  idx: number,
  had: Choice | undefined,
  want: Choice,
  restore: boolean,
): Promise<{ left: Choice | undefined; item?: ImportItem; error?: unknown }> {
  const send = async (body: { skip: true } | { entry_id: string }) => {
    const { data } = await api.POST("/me/imports/{id}/items/{idx}/resolve", {
      params: { path: { id: importId, idx } },
      body,
    });
    if (!data) throw new Error("The server answered without data.");
    return data;
  };
  let left = had;
  try {
    if (!want.entryId) {
      if (had && !had.entryId) return { left };
      return { item: await send({ skip: true }), left: want };
    }
    if (had?.entryId === want.entryId) return { left };
    if (had?.entryId) {
      try {
        await send({ skip: true });
        left = {};
      } catch (error) {
        // Skipped elsewhere meanwhile: choosing works as well.
        if (!isApiError(error, "import_item_state")) throw error;
      }
    }
    return { item: await send({ entry_id: want.entryId }), left: want };
  } catch (error) {
    if (restore && had?.entryId && left !== had) {
      try {
        await send({ entry_id: had.entryId });
        left = had;
      } catch {
        // It stays skipped, which the page shows.
      }
    }
    return { left, error };
  }
}

/** Counts and other pages are stale; the rows on screen stay, so an answered one doesn't jump away. */
function refresh(queryClient: QueryClient) {
  const key = (queryKey: QueryKey) => (typeof queryKey[1] === "string" ? queryKey[1] : "");
  const rows = (queryKey: QueryKey) => key(queryKey) === "/me/imports/{id}/items";
  void queryClient.invalidateQueries({ predicate: (q) => rows(q.queryKey), refetchType: "none" });
  void queryClient.invalidateQueries({
    predicate: (q) => key(q.queryKey).startsWith("/me/imports") && !rows(q.queryKey),
  });
}

export class AnswerStore {
  private picks: ReadonlyMap<number, Pick> = new Map();
  private readonly listeners = new Set<() => void>();
  private readonly running = new Set<number>();

  constructor(
    private readonly queryClient: QueryClient,
    private readonly importId: string,
  ) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly snapshot = () => this.picks;

  /** Picked or refused: the server doesn't have these and isn't being told. */
  unsent(): number {
    return this.live()
      ? [...this.picks.values()].filter((p) => p.status === "picked" || p.status === "failed").length
      : 0;
  }

  /**
   * Answers a title, or takes back an answer that wasn't sent (`want` undefined). With
   * `saveNow` it goes to the server at once.
   */
  answer(row: ImportItem, want: Choice | undefined, saveNow: boolean) {
    const before = this.picks.get(row.idx);
    if (!want) {
      this.discard([row.idx]);
      return;
    }
    // A row on screen may be older than what was saved from it.
    const had = before ? before.had : choiceOf(row);
    this.put([[row.idx, { title: row.title, want, had, status: saveNow ? "saving" : "picked" }]]);
    if (saveNow) void this.save(row.idx);
  }

  retry(saveNow: boolean) {
    for (const [idx, pick] of this.picks) {
      if (pick.status !== "failed") continue;
      this.put([[idx, { ...pick, error: undefined, status: saveNow ? "saving" : "picked" }]]);
      if (saveNow) void this.save(idx);
    }
  }

  discard(idxs: Iterable<number>) {
    const after = new Map(this.picks);
    for (const idx of idxs) after.delete(idx);
    this.emit(after);
  }

  /** Rows read at `readAt` show what was saved before that, and anything changed elsewhere since. */
  forgetSaved(readAt: number) {
    const old = [...this.picks].filter(([, p]) => p.status === "saved" && (p.savedAt ?? 0) < readAt);
    if (old.length > 0) this.discard(old.map(([idx]) => idx));
  }

  /** Forgets the answers that weren't sent. */
  discardUnsent() {
    this.discard([...this.picks].filter(([, p]) => p.status === "picked" || p.status === "failed").map(([idx]) => idx));
  }

  /** Sends all picked answers, a call's worth at a time. */
  async sendPicked(): Promise<{ resolved: number; skipped: number; refused: number }> {
    const chosen = [...this.picks].filter(([, p]) => p.status === "picked");
    this.put(chosen.map(([idx, p]) => [idx, { ...p, status: "saving" }]));
    const total = { resolved: 0, skipped: 0, refused: 0 };
    try {
      for (const choices of choiceBatches(chosen.map(([idx, p]) => [idx, p.want]))) {
        const { data } = await api.POST("/me/imports/{id}/items/resolve", {
          params: { path: { id: this.importId } },
          body: { choices },
        });
        if (!data) throw new Error("The server answered without data.");
        total.resolved += data.resolved;
        total.skipped += data.skipped;
        total.refused += data.refused;
        this.put(
          data.results.flatMap((result): Array<[number, Pick]> => {
            const pick = this.picks.get(result.idx);
            if (!pick) return [];
            return result.status === "refused"
              ? [[result.idx, { ...pick, status: "failed", error: refusal(result.code, result.message) }]]
              : [[result.idx, { ...pick, status: "saved", had: pick.want, savedAt: Date.now() }]];
          }),
        );
      }
    } catch (error) {
      // What a call answered stays done; the rest can be tried again.
      this.put(
        chosen.flatMap(([idx]): Array<[number, Pick]> => {
          const pick = this.picks.get(idx);
          return pick?.status === "saving" ? [[idx, { ...pick, status: "failed", error: errorMessage(error) }]] : [];
        }),
      );
    } finally {
      refresh(this.queryClient);
    }
    return total;
  }

  /** One title's saves go one after another, the latest answer last. */
  private async save(idx: number) {
    if (this.running.has(idx)) return;
    this.running.add(idx);
    let sent = false;
    for (;;) {
      const pick = this.picks.get(idx);
      if (pick?.status !== "saving") break;
      sent = true;
      const { left, error } = await changeChoice(this.importId, idx, pick.had, pick.want, false);
      const now = this.picks.get(idx);
      if (!now) break;
      if (now.want !== pick.want) {
        this.put([[idx, { ...now, had: left }]]);
        continue;
      }
      let why: string | undefined;
      if (error)
        why = isApiError(error, "import_preview_unfinished") ? refusal(error.code, undefined) : errorMessage(error);
      this.put([[idx, { ...now, had: left, status: error ? "failed" : "saved", error: why, savedAt: Date.now() }]]);
    }
    this.running.delete(idx);
    if (sent) refresh(this.queryClient);
  }

  /** Signing out clears the cache, and with it these answers. */
  private live(): boolean {
    return this.queryClient.getQueryData(answersKey(this.importId)) === this;
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    if (this.live()) event.preventDefault();
  };

  private put(entries: Array<[number, Pick]>) {
    this.emit(new Map([...this.picks, ...entries]));
  }

  private emit(picks: ReadonlyMap<number, Pick>) {
    this.picks = picks;
    if ([...picks.values()].some((p) => p.status !== "saved")) window.addEventListener("beforeunload", this.warn);
    else window.removeEventListener("beforeunload", this.warn);
    for (const listener of this.listeners) listener();
  }
}

/** Not under "/me/imports": refetching imports must leave the answers alone. */
export const answersKey = (importId: string) => ["import-answers", importId] as const;

/** An import's answers, kept for as long as the app runs and the user stays signed in. */
export function useAnswers(importId: string) {
  const queryClient = useQueryClient();
  const store = useMemo(() => {
    const kept = queryClient.getQueryData<AnswerStore>(answersKey(importId));
    if (kept) return kept;
    queryClient.setQueryDefaults(["import-answers"], { gcTime: Number.POSITIVE_INFINITY, structuralSharing: false });
    const fresh = new AnswerStore(queryClient, importId);
    queryClient.setQueryData(answersKey(importId), fresh);
    return fresh;
  }, [queryClient, importId]);
  const picks = useSyncExternalStore(store.subscribe, store.snapshot);
  return { store, picks };
}

/** Deleting an import takes its answers along. */
export function forgetAnswers(queryClient: QueryClient, importId: string) {
  queryClient.getQueryData<AnswerStore>(answersKey(importId))?.discardUnsent();
  queryClient.removeQueries({ queryKey: answersKey(importId) });
}
