// SPDX-License-Identifier: GPL-3.0-or-later

// The controls of a work's source order, and what goes with pinning a copy. Loaded when one of
// them is shown (see source-order-lazy.tsx).

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronsUp, GripVertical } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { errorMessage } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { SourceIcon } from "@/components/source-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  applyMove,
  type Change,
  isFirst,
  type Move,
  OrderChanged,
  type Ranked,
  ranked,
  refreshOrder,
  saveMove,
  undoChanges,
} from "./source-order";

type Work = components["schemas"]["Work"];

interface Done {
  text: string;
  changes?: Change[];
  /** The server's order couldn't be read after a failed save. */
  unknown?: boolean;
}

/** Two saves in a row as one, so that "Undo" takes back both. */
function together(before: Done | undefined, next: Done | undefined): Done | undefined {
  // Nothing to write: the order was so already, so an earlier place may no longer be right.
  if (!next) return before && { ...before, text: "Saved." };
  if (!before?.changes || !next.changes) return next;
  const changes = next.changes.flatMap((c) => {
    const first = before.changes?.find((b) => b.id === c.id);
    // Changed by someone else in between: only the later save can be taken back.
    return first?.to === c.from ? [{ ...c, from: first.from }] : [];
  });
  return changes.length === next.changes.length ? { text: next.text, changes } : next;
}

/** Whether the work was read again since it was last known to be out of date. */
const wasRead = (client: QueryClient, workId: string) =>
  client
    .getQueryCache()
    .findAll({
      queryKey: $api.queryOptions("get", "/works/{work_id}", { params: { path: { work_id: workId } } }).queryKey,
      // Once the page is left nothing reads it again, and a failure must still be said.
      type: "active",
    })
    .every((query) => !query.state.isInvalidated);

/** Saving moves of one work's order: what is on its way, what was saved, and taking it back. */
function useSaveOrder(workId: string) {
  const queryClient = useQueryClient();
  // The order as asked for, while it's being saved.
  const [pending, setPending] = useState<string[]>();
  const [saved, setSaved] = useState<Done>();
  // Moves asked for while one is being saved wait their turn.
  const queue = useRef<(() => Promise<Done | undefined>)[]>([]);
  const busy = useRef(false);
  const run = async (action: () => Promise<Done | undefined>) => {
    queue.current.push(action);
    setSaved({ text: "Saving…" });
    if (busy.current) return;
    busy.current = true;
    let done: Done | undefined;
    // Whether any move of this run was written.
    let kept = false;
    for (let next = queue.current.shift(); next; next = queue.current.shift()) {
      try {
        const result = await next();
        kept ||= result !== undefined;
        done = together(done, result);
        if (queue.current.length === 0) await refreshOrder(queryClient, workId);
      } catch (error) {
        // What waited was asked of an order that didn't come about.
        queue.current = [];
        await refreshOrder(queryClient, workId);
        if (!wasRead(queryClient, workId)) {
          done = {
            text: "The save didn't finish and the order couldn't be read again, so it isn't known which order the server has.",
            unknown: true,
          };
          continue;
        }
        const changed = kept ? "a later move wasn't saved" : "nothing was saved";
        toast.error(
          error instanceof OrderChanged
            ? `The sources changed meanwhile: ${changed}. Look at the order and try again.`
            : `${kept ? "A later move" : "The order"} wasn't saved: ${errorMessage(error)} It shows as the server has it now.`,
        );
        // An earlier "isn't known" is out of date now that the order was read.
        if (done?.unknown) done = undefined;
        done = kept ? { ...done, text: "The moves before it were saved." } : undefined;
      }
    }
    busy.current = false;
    setSaved(done);
    setPending(undefined);
  };
  return {
    pending,
    saved,
    save: (move: Move, ids: string[], text: (order: Change[]) => string) => {
      setPending(ids);
      void run(async () => {
        const changes = await saveMove(workId, move);
        return changes.length > 0 ? { text: text(changes), changes } : undefined;
      });
    },
    undo: (changes: Change[]) =>
      void run(async () => {
        await undoChanges(workId, changes);
        return { text: "The order is as it was before." };
      }),
    reread: async () => {
      await refreshOrder(queryClient, workId);
      if (wasRead(queryClient, workId)) setSaved({ text: "This is the order the server has now." });
    },
  };
}

function Saved({ order }: { order: ReturnType<typeof useSaveOrder> }) {
  const changes = order.saved?.changes;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground empty:hidden">
      <p role="status" className="[overflow-wrap:anywhere]">
        {order.saved?.text}
      </p>
      {changes ? (
        <Button variant="outline" size="sm" onClick={() => order.undo(changes)}>
          Undo
        </Button>
      ) : null}
      {order.saved?.unknown ? (
        <Button variant="outline" size="sm" onClick={() => void order.reread()}>
          Read the order again
        </Button>
      ) : null}
    </div>
  );
}

interface Drag {
  id: string;
  /** Where the pointer took hold, on the page. */
  start: number;
  dy: number;
  /** How many of the other rows are above it now. */
  to: number;
}

/** Which places of the list, counted from 1, hold sources that are equal: each first and last. */
function equalPlaces(list: readonly Ranked[]): [number, number][] {
  const runs: [number, number][] = [];
  list.forEach((source, i) => {
    if (i === 0 || source.priority !== list[i - 1]?.priority) return;
    const last = runs.at(-1);
    if (last?.[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  return runs;
}

/** What to say about equal sources: among them the server takes the newest upload. */
function equalText(runs: readonly [number, number][]): string {
  return runs
    .map(([from, to]) =>
      from === 1
        ? " The first ones are equal now, so the newest upload is used: move one to decide."
        : ` Sources ${from} ${to === from + 1 ? "and" : "to"} ${to} are equal now, so among them the newest upload is used: move one to decide.`,
    )
    .join("");
}

/** The order of a work's sources: drag by the handle, or the buttons. */
export function SourceOrder({ work, canFix }: { work: Work; canFix: boolean }) {
  const order = useSaveOrder(work.id);
  const current = ranked(work);
  const shown = order.pending ? order.pending.flatMap((id) => current.filter((s) => s.id === id)) : current;
  const ids = shown.map((s) => s.id);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const [drag, setDrag] = useState<Drag>();
  // A row moved in the page can drop the keyboard: whatever had it when the list was drawn again
  // gets it back. Nothing is remembered from earlier, so it never pulls someone back.
  const listRef = useRef<HTMLOListElement>(null);
  const held = useRef<HTMLElement>(null);
  held.current = listRef.current?.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  useLayoutEffect(() => {
    if (document.activeElement === document.body) held.current?.focus();
  });

  const move = (source: Ranked, what: Move) => {
    const next = applyMove(ids, what);
    if (!next) return;
    // The first one can be asked to be first: that settles a tie.
    const settles = "first" in what && !isFirst(shown, source.id);
    if (!settles && next.every((id, i) => id === ids[i])) return;
    order.save(
      what,
      next,
      // From the order as saved, which a change made elsewhere may have made another.
      (saved) =>
        `${source.source.name} is now ${saved.findIndex((c) => c.id === source.id) + 1} of ${saved.length}. Saved.`,
    );
  };

  const others = drag ? ids.filter((id) => id !== drag.id) : [];
  const drop = useRef<() => void>(() => undefined);
  drop.current = () => {
    const source = shown.find((s) => s.id === drag?.id);
    if (drag && source && ids.indexOf(source.id) !== drag.to) {
      move(source, { id: source.id, before: others[drag.to] ?? null });
    }
  };
  const dragging = drag?.id;
  const latest = useRef({ others });
  latest.current = { others };
  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      const to = latest.current.others.filter((id) => {
        const box = rows.current.get(id)?.getBoundingClientRect();
        return box && box.top + box.height / 2 < event.clientY;
      }).length;
      setDrag((d) => d && { ...d, dy: event.pageY - d.start, to });
    };
    const end = () => {
      drop.current();
      setDrag(undefined);
    };
    const cancel = () => setDrag(undefined);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [dragging]);

  const take = (id: string, event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setDrag({ id, start: event.pageY, dy: 0, to: ids.indexOf(id) });
  };

  if (shown.length < 2) return null;
  const tied = shown[0]?.priority === shown[1]?.priority && !order.pending;
  return (
    <section aria-labelledby="source-order" className="grid gap-2 rounded-xl border bg-card p-4">
      <h3 id="source-order" className="font-medium">
        Source order
      </h3>
      <p className="text-sm text-muted-foreground">
        The first source with a chapter is used, after preferred language and source health.
        {order.pending ? "" : equalText(equalPlaces(shown))}
      </p>
      <ol ref={listRef} className="grid gap-2" aria-label="Source order">
        {shown.map((s, i) => {
          const gap = drag && drag.to !== ids.indexOf(drag.id) ? others[drag.to] : undefined;
          const name = s.source.name;
          return (
            <li
              key={s.id}
              ref={(element) => {
                if (element) rows.current.set(s.id, element);
                else rows.current.delete(s.id);
              }}
              className={cn(
                "flex flex-wrap items-center gap-2 rounded-lg border bg-background p-2",
                gap === s.id && "border-t-4 border-t-primary",
                drag && drag.to === others.length && s.id === others.at(-1) && drag.to !== ids.indexOf(drag.id)
                  ? "border-b-4 border-b-primary"
                  : undefined,
                drag?.id === s.id && "relative z-10 shadow-lg",
              )}
              style={drag?.id === s.id ? { transform: `translateY(${drag.dy}px)` } : undefined}
            >
              {canFix ? (
                // For pointers only: the buttons do the same for the keyboard and screen readers.
                <span
                  aria-hidden
                  data-drag-handle
                  title="Drag to reorder"
                  className="flex size-9 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground select-none"
                  onPointerDown={(event) => take(s.id, event)}
                >
                  <GripVertical className="size-4" />
                </span>
              ) : null}
              <span className="text-sm tabular-nums text-muted-foreground" aria-hidden>
                {i + 1}
              </span>
              <SourceIcon name={name} url={s.source.icon_url} className="size-6" />
              <p className="min-w-0 flex-1 basis-24 text-sm font-medium [overflow-wrap:anywhere]">
                {name} <span className="text-xs text-muted-foreground uppercase">{s.source.lang}</span>
              </p>
              {i === 0 && !tied ? <Badge variant="secondary">Used first</Badge> : null}
              {canFix ? (
                <div className="ml-auto flex">
                  {(
                    [
                      ["first", ChevronsUp, isFirst(shown, s.id), { id: s.id, first: true }],
                      ["up", ArrowUp, i === 0, { id: s.id, before: ids[i - 1] ?? null }],
                      ["down", ArrowDown, i === ids.length - 1, { id: s.id, after: ids[i + 1] ?? "" }],
                    ] as const
                  ).map(([label, Icon, off, what]) => (
                    <Button
                      key={label}
                      variant="ghost"
                      size="icon"
                      className="size-9 aria-disabled:opacity-40"
                      aria-label={label === "first" ? `Use ${name} first` : `Move ${name} ${label}`}
                      title={label === "first" ? "Use first" : `Move ${label}`}
                      // Not disabled: the keyboard would be lost on reaching an end.
                      aria-disabled={off || undefined}
                      onClick={() => {
                        if (!off) move(s, what);
                      }}
                    >
                      <Icon aria-hidden />
                    </Button>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      <Saved order={order} />
    </section>
  );
}

/** Beside a copy chosen by hand: puts its source first for every chapter. Offered, never done by itself. */
export function UseSourceFirst({ work, seriesId }: { work: Work; seriesId: string }) {
  const order = useSaveOrder(work.id);
  const list = ranked(work);
  const source = list.find((s) => s.id === seriesId)?.source;
  const offered = list.length > 1 && source && !isFirst(list, seriesId) && !order.pending;
  if (!offered && !order.saved) return null;
  return (
    <div className="grid basis-full justify-items-start gap-1">
      {offered ? (
        <>
          <Button
            variant="outline"
            size="sm"
            className="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal"
            onClick={() =>
              order.save(
                { id: seriesId, first: true },
                [seriesId, ...list.map((s) => s.id).filter((id) => id !== seriesId)],
                () => `${source.name} is now first for this work. Saved.`,
              )
            }
          >
            <ChevronsUp aria-hidden />
            Use this source first for the whole work
          </Button>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            Moves {source.name} to the top of this work's sources: used for every chapter it has, after preferred
            language and source health.
          </p>
        </>
      ) : null}
      <Saved order={order} />
    </div>
  );
}

/**
 * Says that the downloaded file is still what's read, when another copy was chosen by hand.
 * Asks for both only where that can be so: a chosen and downloaded chapter.
 */
export function DownloadNote({ workId, chapterId }: { workId: string; chapterId: string }) {
  const { user } = useMe();
  const queryClient = useQueryClient();
  const detail = $api.useQuery("get", "/works/{work_id}/chapters/{chapter_id}", {
    params: { path: { work_id: workId, chapter_id: chapterId } },
  });
  const pages = $api.useQuery("get", "/chapters/{chapter_id}/pages", {
    params: { path: { chapter_id: chapterId }, query: {} },
  });
  const remove = $api.useMutation("delete", "/chapters/{chapter_id}/file", {
    onSuccess: () => void refreshOrder(queryClient, workId),
    onError: (error) => toast.error(errorMessage(error)),
  });
  const chosen = detail.data?.chapter.chosen;
  const file = pages.data?.origin === "file" ? pages.data.variant : undefined;
  if (!detail.data?.chapter.pinned || !chosen || !file || chosen.id === file.id) return null;
  return (
    <div className="flex basis-full flex-wrap items-center gap-2 text-xs text-warning">
      <p className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
        The downloaded file ({file.source_name}) is still shown, not the chosen copy.
        {user.role === "admin" ? "" : " An admin can delete the download."}
      </p>
      {user.role === "admin" ? (
        <Button
          variant="outline"
          size="sm"
          className="text-foreground"
          disabled={remove.isPending}
          onClick={() => remove.mutate({ params: { path: { chapter_id: chapterId } } })}
        >
          Delete the download
        </Button>
      ) : null}
    </div>
  );
}
