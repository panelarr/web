// SPDX-License-Identifier: GPL-3.0-or-later

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { ApiError, errorMessage, isApiError, NETWORK_ERROR } from "@/api/errors";
import { isLeaving } from "@/api/person";
import { appliesAtOnce, type Import, type ImportItem, importQuery } from "./imports";

// The answers to an import's titles that the server may not have yet. They live outside the
// page (in the query cache, so signing out drops them): switching tabs or leaving keeps them,
// a save in flight goes on, and a reload warns while any of them isn't saved.

/** The most choices one `items/resolve` call takes. */
const MAX_CHOICES = 100;

/**
 * How long to wait before choices refused as `source_busy` are sent again, in milliseconds. There
 * are as many rounds as waits: after that many in a row in which none got through, the web app
 * gives up. A round in which some did starts the count again.
 */
export const RESEND = { delays: [3000, 6000, 12_000, 24_000] };

const STAYED_BUSY = "The source stayed busy.";
const STOPPED = "The source was busy, and you stopped sending it again.";
const NOT_SENT = "Not sent: you stopped before its turn.";

/** A catalogue entry, or none to skip the title. */
export interface Choice {
  entryId?: string | undefined;
  /**
   * What the server has for a title that goes to a series without metadata: it has a work and
   * no entry. Never something to ask for.
   */
  workId?: string | undefined;
  /** The server has the entry, but adding it after apply didn't finish: skip it and choose again. */
  unapplied?: boolean | undefined;
}

export interface Pick {
  title: string;
  want: Choice;
  /** What the server has for the title; undefined while it's unanswered. */
  had: Choice | undefined;
  /** `waiting`: its source was busy, and the web app will send it again. */
  status: "picked" | "saving" | "waiting" | "saved" | "failed";
  /** It was sent for good and only the source was in the way: trying again sends it at once. */
  confirmed?: boolean | undefined;
  /** Why it failed; on a saved answer, why the server holds another one than was asked for. */
  error?: string | undefined;
  /** When the server took it: rows read after that are newer than the answer. */
  savedAt?: number | undefined;
}

export function isSkip(choice: Choice): boolean {
  return !choice.entryId && !choice.workId;
}

/** What the server has for a row: an entry, a series without one, skipped, or nothing yet. */
export function choiceOf(row: ImportItem): Choice | undefined {
  if (row.result === "skipped") return {};
  const matched = row.outcome === "ready" || row.outcome === "in_library" || row.outcome === "source_missing";
  if (row.result || !matched) return undefined;
  if (row.entry_id) return { entryId: row.entry_id };
  return row.work_id ? { workId: row.work_id } : undefined;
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

/** Whether a call failed without saying if the server did it: no answer, or a failure on the way. */
function unclear(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === NETWORK_ERROR || error.status >= 500 || error.code === "import_item_state";
}

/** What the server has for these titles now. */
async function readItems(importId: string, idxs: ReadonlySet<number>): Promise<Map<number, ImportItem>> {
  const found = new Map<number, ImportItem>();
  let token = "";
  do {
    const { data } = await api.GET("/me/imports/{id}/items", {
      params: { path: { id: importId }, query: { page_size: 200, ...(token ? { page_token: token } : {}) } },
    });
    if (!data) throw new Error("The server answered without data.");
    for (const item of data.items) if (idxs.has(item.idx)) found.set(item.idx, item);
    token = data.next_page_token;
  } while (token && found.size < idxs.size);
  if (found.size < idxs.size) throw new Error("The import doesn't list that title.");
  return found;
}

/**
 * What a title as read from the server means for a wanted choice: what the server has, and
 * whether that is the choice. Once an import is applied, an entry only counts when it was added.
 */
function compare(item: ImportItem, want: Choice, atOnce: boolean): { left: Choice | undefined; taken: boolean } {
  const imported = item.result === "applied" || item.result === "already_imported";
  let left = choiceOf(item);
  if (imported) left = item.entry_id ? { entryId: item.entry_id } : { workId: item.work_id };
  else if (left && !isSkip(left) && atOnce) left = { ...left, unapplied: true };
  const taken = left !== undefined && left.entryId === want.entryId && !left.workId && !left.unapplied;
  return { left, taken };
}

interface Changed {
  left: Choice | undefined;
  item?: ImportItem;
  error?: unknown;
  /** The server couldn't be read after a call without a clear answer: `left` may be wrong. */
  doubt?: boolean;
  /** The series turned out to be in the library, so the change wasn't taken. */
  added?: boolean;
}

/**
 * Makes the server's choice for one title `want`. A title that has an entry takes another only
 * after it was skipped; if the new one is refused, `restore` puts the old one back (only for an
 * import that isn't applied, where choosing adds nothing yet). `left` is what the server has
 * afterwards: after a call without a clear answer the title is read again, and with `doubt`
 * (that reading failed last time) it is read first.
 */
export async function changeChoice(
  importId: string,
  idx: number,
  had: Choice | undefined,
  want: Choice,
  { restore = false, doubt = false, atOnce = false } = {},
): Promise<Changed> {
  const send = async (body: { skip: true } | { entry_id: string }) => {
    const { data } = await api.POST("/me/imports/{id}/items/{idx}/resolve", {
      params: { path: { id: importId, idx } },
      body,
    });
    if (!data) throw new Error("The server answered without data.");
    return data;
  };
  const read = async () => {
    const item = (await readItems(importId, new Set([idx]))).get(idx) as ImportItem;
    return { item, ...compare(item, want, atOnce) };
  };
  let left = had;
  let added = false;
  try {
    if (doubt) {
      const now = await read();
      if (now.taken) return { left: now.left, item: now.item };
      left = now.left;
    }
  } catch (error) {
    return { left, error, doubt: true };
  }
  const before = left;
  try {
    if (!want.entryId) {
      if (before && isSkip(before)) return { left };
      return { item: await send({ skip: true }), left: want };
    }
    if (before?.entryId === want.entryId && !before.unapplied) return { left };
    // A series without metadata takes an entry in one step: skipped first, it could lose its work.
    if (before?.entryId) {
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
    let unsure = false;
    if (unclear(error)) {
      try {
        const now = await read();
        if (now.taken) return { left: now.left, item: now.item };
        left = now.left;
        added = now.item.result === "applied" || now.item.result === "already_imported";
      } catch {
        unsure = true;
      }
    }
    if (!unsure && restore && before?.entryId && left && isSkip(left)) {
      try {
        await send({ entry_id: before.entryId });
        left = before;
      } catch (failed) {
        // It stays skipped, which the page shows, unless this reply got lost too.
        if (unclear(failed)) {
          try {
            left = (await read()).left;
          } catch {
            unsure = true;
          }
        }
      }
    }
    return { left, error, doubt: unsure, added };
  }
}

const ADDED = "It's in your library already, so that answer wasn't saved.";

/** Why a title's save failed, for the row and the bar. */
function failure(error: unknown, doubt: boolean | undefined, mayBeIn?: boolean): string {
  if (isApiError(error, "import_preview_unfinished")) return refusal(error.code, undefined);
  if (!doubt) return errorMessage(error);
  const unknown = mayBeIn ? "saved: the series may be in your library" : "saved";
  return `Couldn't tell whether it was ${unknown}. ${errorMessage(error)}`;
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
  /**
   * Titles whose last save got no clear answer and couldn't be read since, each with whether it
   * may have added the series to the library. Kept apart from the picks: discarding an answer
   * doesn't tell what the server has.
   */
  private doubts: ReadonlyMap<number, boolean> = new Map();
  /** Titles a busy source refused since the last time nothing was waiting: what progress counts. */
  private readonly held = new Set<number>();
  private resending = false;
  /**
   * Titles a round has taken up and not sent yet: stopping takes them back. Each with the answer
   * that round is about, so a round that ends leaves a later one's alone.
   */
  private readonly queued = new Map<number, Pick | undefined>();
  /** Stopped, and nothing was sent or taken up since. */
  private halted = false;
  /** Titles in a call that adds to the library: their answer can't change until it's back. */
  private readonly sending = new Set<number>();
  /** How often the user stopped: a call knows whether that happened while it was out. */
  private stops = 0;
  private retryAfter = 0;
  private wake: (() => void) | undefined;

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

  /** Everything signing out would lose, saves still on their way included. */
  unsaved(): number {
    return [...this.picks.values()].filter((p) => p.status !== "saved").length;
  }

  /** Whether the server may or may not have a change to this title; without one, to how many. */
  inDoubt(idx: number): boolean {
    return this.doubts.has(idx);
  }
  doubtful(): number {
    return this.doubts.size;
  }

  /** Whether this title's answer is in a call right now that adds to the library. */
  locked(idx: number): boolean {
    return this.sending.has(idx);
  }

  /** Choices a busy source refused that are still on their way. */
  busy(): { left: number; total: number; stopping: boolean } | undefined {
    const statuses = [...this.held].map((idx) => this.picks.get(idx)?.status);
    const left = statuses.filter((s) => s === "waiting" || s === "saving").length;
    return this.resending && left > 0 ? { left, total: this.held.size, stopping: this.halted } : undefined;
  }

  waiting(): number {
    return this.waitingIdxs().length;
  }

  /**
   * Ends every round at once: what waits or didn't have its turn stays unsaved, with "Try
   * again". The call under way is finished, and its outcome shows.
   */
  stop() {
    this.stops++;
    this.halted = true;
    const unsent = [...this.queued.keys()].filter(
      (idx) => !this.running.has(idx) && this.picks.get(idx)?.status === "saving",
    );
    this.queued.clear();
    this.put(
      [...unsent, ...this.waitingIdxs()].map((idx) => [
        idx,
        {
          ...(this.picks.get(idx) as Pick),
          status: "failed",
          error: this.held.has(idx) ? STOPPED : NOT_SENT,
          confirmed: true,
        },
      ]),
    );
    this.wake?.();
  }

  /** One title's choice from the dialog that a busy source refused. */
  later(row: ImportItem, want: Choice, had: Choice | undefined, retryAfter?: number) {
    this.halted = false;
    this.put([[row.idx, this.hold(row.idx, { title: row.title, want, had, status: "waiting" }, retryAfter)]]);
    void this.resend();
  }

  /** Reads the titles in doubt again, so the page says what the server has. */
  async check() {
    const idxs = new Set([...this.doubts.keys()].filter((idx) => !this.running.has(idx)));
    if (idxs.size === 0) return;
    const asked = [...this.picks].filter(([idx, p]) => idxs.has(idx) && p.status === "failed");
    this.put(asked.map(([idx, p]) => [idx, { ...p, status: "saving" }]));
    const reading = new Map(asked.map(([idx]) => [idx, this.picks.get(idx)]));
    // A pick made meanwhile has its own save: leave that one alone.
    const same = (idx: number) => this.picks.get(idx) === reading.get(idx);
    try {
      const items = await readItems(this.importId, idxs);
      this.doubts = new Map([...this.doubts].filter(([idx]) => !idxs.has(idx)));
      this.put(
        asked.flatMap(([idx]): Array<[number, Pick]> => {
          const now = this.picks.get(idx);
          const item = items.get(idx);
          if (!now || !item || !same(idx)) return [];
          const { left, taken } = compare(item, now.want, this.atOnce());
          return taken
            ? [[idx, { ...now, had: left, status: "saved", error: undefined, savedAt: Date.now() }]]
            : [[idx, { ...now, had: left, status: "failed", error: "The server didn't get it." }]];
        }),
      );
      refresh(this.queryClient);
    } catch {
      this.put(asked.filter(([idx]) => same(idx)));
    }
  }

  /**
   * One title's change from the dialog, which shows the outcome itself. Only a change that may
   * or may not have been made is kept as an answer, so the page doesn't forget about it.
   */
  async choose(row: ImportItem, want: Choice, restore: boolean) {
    const before = this.picks.get(row.idx);
    const had = before ? before.had : choiceOf(row);
    const result = await changeChoice(this.importId, row.idx, had, want, {
      restore,
      doubt: this.doubts.has(row.idx),
      atOnce: this.atOnce(),
    });
    this.mark(row.idx, result.doubt, !!want.entryId);
    if (result.error && result.doubt) {
      const error = failure(result.error, true, this.doubts.get(row.idx));
      this.put([[row.idx, { title: row.title, want, had: result.left, status: "failed", error }]]);
    } else if (result.error && before) {
      // The dialog says why; an earlier answer goes on from what the server has now.
      const kept = before.status === "saved" ? (result.left ?? before.want) : before.want;
      this.put([[row.idx, { ...before, had: result.left, want: kept }]]);
    }
    return result;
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
    // A new answer isn't the one the busy source held up.
    this.held.delete(row.idx);
    this.put([[row.idx, { title: row.title, want, had, status: saveNow ? "saving" : "picked" }]]);
    if (saveNow) void this.save(row.idx);
  }

  retry(saveNow: boolean) {
    // Those only a busy source held up were confirmed already: they go again together.
    const confirmed: number[] = [];
    for (const [idx, pick] of this.picks) {
      if (pick.status !== "failed") continue;
      const together = !saveNow && pick.confirmed;
      if (together) confirmed.push(idx);
      this.put([[idx, { ...pick, error: undefined, status: saveNow ? "saving" : "picked" }]]);
      if (saveNow) void this.save(idx);
    }
    if (confirmed.length > 0) void this.send(confirmed).then(() => this.resend());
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
    const total = await this.send([...this.picks].filter(([, p]) => p.status === "picked").map(([idx]) => idx));
    void this.resend();
    return total;
  }

  private async send(idxs: number[]): Promise<{ resolved: number; skipped: number; refused: number }> {
    this.halted = false;
    this.put(
      idxs.flatMap((idx): Array<[number, Pick]> => {
        const pick = this.picks.get(idx);
        return pick ? [[idx, { ...pick, status: "saving" }]] : [];
      }),
    );
    // The answers this round is about. One changed, stopped or dropped before its turn is left out.
    const taken = new Map(idxs.map((idx) => [idx, this.picks.get(idx)]));
    const ours = (idx: number) => this.picks.get(idx)?.status === "saving" && this.picks.get(idx) === taken.get(idx);
    // A call for many can't replace an entry: those go one by one, as do titles to read first.
    const single: number[] = [];
    const chosen: number[] = [];
    for (const [idx, pick] of taken) {
      if (!pick) continue;
      this.queued.set(idx, pick);
      (pick.had?.entryId || this.doubts.has(idx) ? single : chosen).push(idx);
    }
    const total = { resolved: 0, skipped: 0, refused: 0 };
    const count = (want: Choice) => {
      if (want.entryId) total.resolved++;
      else total.skipped++;
    };
    try {
      for (const idx of single) {
        // Signed out, or the import deleted: nothing more goes out.
        if (!this.live()) return total;
        if (!ours(idx)) continue;
        this.queued.delete(idx);
        const done = await this.save(idx);
        if (done) count(done);
      }
      for (let at = 0; at < chosen.length; at += MAX_CHOICES) {
        if (!this.live()) return total;
        const call = chosen.slice(at, at + MAX_CHOICES).filter(ours);
        if (call.length > 0) await this.sendMany(call, total);
      }
    } catch (error) {
      // What a call answered stays done. The server may have taken more than it got to say.
      const open = chosen.filter(ours);
      let items: Map<number, ImportItem> | undefined;
      if (unclear(error)) {
        try {
          items = await readItems(this.importId, new Set(open));
        } catch {
          for (const idx of open) this.mark(idx, true, !!this.picks.get(idx)?.want.entryId);
        }
      }
      this.put(
        open.filter(ours).map((idx): [number, Pick] => {
          const pick = this.picks.get(idx) as Pick;
          const item = items?.get(idx);
          const now = item ? compare(item, pick.want, this.atOnce()) : undefined;
          if (now?.taken) {
            count(pick.want);
            return [idx, { ...pick, status: "saved", had: now.left, savedAt: Date.now() }];
          }
          const had = now ? now.left : pick.had;
          const why = failure(error, this.doubts.has(idx), this.doubts.get(idx));
          return [idx, { ...pick, had, status: "failed", error: why }];
        }),
      );
    } finally {
      for (const [idx, pick] of taken) if (this.queued.get(idx) === pick) this.queued.delete(idx);
      refresh(this.queryClient);
    }
    return total;
  }

  /** One call for many titles. Their rows are locked until it's back, so it's what they show. */
  private async sendMany(idxs: number[], total: { resolved: number; skipped: number; refused: number }) {
    const stops = this.stops;
    const wants = idxs.map((idx): [number, Choice] => [idx, (this.picks.get(idx) as Pick).want]);
    for (const idx of idxs) {
      this.queued.delete(idx);
      this.sending.add(idx);
    }
    this.emit(new Map(this.picks));
    const unlock = () => {
      for (const idx of idxs) this.sending.delete(idx);
    };
    const { data } = await api
      .POST("/me/imports/{id}/items/resolve", {
        params: { path: { id: this.importId } },
        body: { choices: choiceBatches(wants)[0] ?? [] },
      })
      .finally(unlock);
    if (!data) throw new Error("The server answered without data.");
    total.resolved += data.resolved;
    total.skipped += data.skipped;
    total.refused += data.refused;
    this.put(
      data.results.flatMap((result): Array<[number, Pick]> => {
        const pick = this.picks.get(result.idx);
        if (!pick) return [];
        if (result.code === "source_busy") {
          total.refused--;
          return [[result.idx, this.hold(result.idx, pick, 0, this.stops !== stops)]];
        }
        return result.status === "refused"
          ? [[result.idx, { ...pick, status: "failed", error: refusal(result.code, result.message) }]]
          : [[result.idx, { ...pick, status: "saved", had: pick.want, savedAt: Date.now() }]];
      }),
    );
  }

  /**
   * One title's saves go one after another, the latest answer last. Returns the choice the
   * server took last, if it took one.
   */
  private async save(idx: number): Promise<Choice | undefined> {
    if (this.running.has(idx)) return;
    this.running.add(idx);
    this.halted = false;
    let sent = false;
    let done: Choice | undefined;
    for (;;) {
      const pick = this.picks.get(idx);
      if (pick?.status !== "saving" || !this.live()) break;
      sent = true;
      const stops = this.stops;
      const atOnce = this.atOnce();
      // Before apply a newer answer simply follows; one that adds to the library is waited for.
      if (atOnce) {
        this.sending.add(idx);
        this.emit(new Map(this.picks));
      }
      const { left, error, doubt, added } = await changeChoice(this.importId, idx, pick.had, pick.want, {
        doubt: this.doubts.has(idx),
        atOnce,
      });
      this.sending.delete(idx);
      this.mark(idx, doubt, atOnce && !!pick.want.entryId);
      if (!error) done = pick.want;
      const now = this.picks.get(idx);
      if (!now) break;
      if (now.want !== pick.want) {
        this.put([[idx, { ...now, had: left }]]);
        continue;
      }
      if (isApiError(error, "source_busy")) {
        this.put([[idx, this.hold(idx, { ...now, had: left }, error.retryAfter, this.stops !== stops)]]);
        break;
      }
      if (added && left) {
        // What the server has is what the row shows from here, and why.
        this.put([[idx, { ...now, want: left, had: left, status: "saved", error: ADDED, savedAt: Date.now() }]]);
        break;
      }
      const why = error ? failure(error, doubt, this.doubts.get(idx)) : undefined;
      this.put([[idx, { ...now, had: left, status: error ? "failed" : "saved", error: why, savedAt: Date.now() }]]);
    }
    this.running.delete(idx);
    if (sent) refresh(this.queryClient);
    if (this.picks.get(idx)?.status === "waiting") void this.resend();
    return done;
  }

  /** A choice a busy source refused: it waits for the next round, unless you stopped meanwhile. */
  private hold(idx: number, pick: Pick, retryAfter = 0, stopped = false): Pick {
    this.held.add(idx);
    this.retryAfter = Math.max(this.retryAfter, retryAfter);
    return stopped
      ? { ...pick, status: "failed", error: STOPPED, confirmed: true }
      : { ...pick, status: "waiting", error: undefined };
  }

  private waitingIdxs(): number[] {
    return [...this.picks].filter(([, p]) => p.status === "waiting").map(([idx]) => idx);
  }

  private giveUp(error: string) {
    this.put(
      this.waitingIdxs().map((idx) => [
        idx,
        { ...(this.picks.get(idx) as Pick), status: "failed", error, confirmed: true },
      ]),
    );
  }

  /** Sends what waits for a busy source, round by round, until none is left or it gives up. */
  private async resend() {
    if (this.resending || this.waiting() === 0) return;
    this.resending = true;
    this.emit(new Map(this.picks));
    let idle = 0;
    while (this.waiting() > 0) {
      const delay = Math.max(RESEND.delays[idle] ?? 0, this.retryAfter * 1000);
      this.retryAfter = 0;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, delay);
        this.wake = () => {
          clearTimeout(timer);
          done();
        };
      });
      // Signed out meanwhile: nothing of this user's is sent any more.
      if (!this.live()) return;
      const idxs = this.waitingIdxs();
      if (idxs.length === 0) break;
      this.put(idxs.map((idx) => [idx, { ...(this.picks.get(idx) as Pick), status: "picked" }]));
      await this.send(idxs);
      idle = this.waiting() < idxs.length ? 0 : idle + 1;
      if (idle >= RESEND.delays.length) this.giveUp(STAYED_BUSY);
    }
    const sent = [...this.held].filter((idx) => this.picks.get(idx)?.status === "saved").length;
    if (sent > 0 && sent === this.held.size) toast.success(`Sent everything a busy source held up (${sent}).`);
    this.held.clear();
    this.resending = false;
    this.emit(new Map(this.picks));
  }

  /** `adding`: the call it is about could have added the series. */
  private mark(idx: number, doubt: boolean | undefined, adding: boolean) {
    const doubts = new Map(this.doubts);
    if (doubt) doubts.set(idx, adding || doubts.get(idx) === true);
    else doubts.delete(idx);
    this.doubts = doubts;
  }

  private atOnce(): boolean {
    const item = this.queryClient.getQueryData<Import>(importQuery(this.importId).queryKey);
    return item !== undefined && appliesAtOnce(item);
  }

  /** Signing out clears the cache, and with it these answers. */
  private live(): boolean {
    return this.queryClient.getQueryData(answersKey(this.importId)) === this;
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    // Not where the page is built anew for somebody else: these answers aren't theirs to save.
    if (this.live() && !isLeaving()) event.preventDefault();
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
  const store = queryClient.getQueryData<AnswerStore>(answersKey(importId));
  store?.stop();
  store?.discardUnsent();
  queryClient.removeQueries({ queryKey: answersKey(importId) });
}
