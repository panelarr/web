// SPDX-License-Identifier: GPL-3.0-or-later

// The controls of a work's source order, and what goes with pinning a copy. Loaded when one of
// them is shown (see source-order-lazy.tsx).

import { useQueryClient } from "@tanstack/react-query";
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

/** Saving moves of one work's order: what is on its way, what was saved, and taking it back. */
function useSaveOrder(workId: string) {
  const queryClient = useQueryClient();
  // The order as asked for, while it's being saved.
  const [pending, setPending] = useState<string[]>();
  const [saved, setSaved] = useState<{ text: string; changes?: Change[] }>();
  const busy = useRef(false);
  const run = async (action: () => Promise<{ text: string; changes?: Change[] } | undefined>) => {
    // A second press while one is on its way would write the same again.
    if (busy.current) return;
    busy.current = true;
    setSaved({ text: "Saving…" });
    try {
      const done = await action();
      await refreshOrder(queryClient, workId);
      setSaved(done);
    } catch (error) {
      setSaved(undefined);
      toast.error(
        error instanceof OrderChanged
          ? "The sources changed meanwhile: nothing was saved. Look at the order and try again."
          : `The order wasn't saved: ${errorMessage(error)} It shows as the server has it now.`,
      );
      await refreshOrder(queryClient, workId);
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  };
  return {
    pending,
    saved,
    save: (move: Move, ids: string[], text: string) =>
      run(async () => {
        setPending(ids);
        const changes = await saveMove(workId, move);
        return changes.length > 0 ? { text, changes } : undefined;
      }),
    undo: (changes: Change[]) =>
      run(async () => {
        await undoChanges(workId, changes);
        return { text: "The order is as it was before." };
      }),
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
        <Button variant="outline" size="sm" onClick={() => void order.undo(changes)}>
          Undo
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

/** The order of a work's sources: drag by the handle, or the buttons. */
export function SourceOrder({ work, canFix }: { work: Work; canFix: boolean }) {
  const order = useSaveOrder(work.id);
  const current = ranked(work);
  const shown = order.pending ? order.pending.flatMap((id) => current.filter((s) => s.id === id)) : current;
  const ids = shown.map((s) => s.id);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const [drag, setDrag] = useState<Drag>();
  // A row moved in the page can drop the keyboard: it goes back to the button pressed.
  const pressed = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (pressed.current && pressed.current !== document.activeElement) pressed.current.focus();
    pressed.current = null;
  });

  const move = (source: Ranked, what: Move) => {
    const next = applyMove(ids, what);
    if (!next) return;
    // The first one can be asked to be first: that settles a tie.
    const settles = "first" in what && !isFirst(shown, source.id);
    if (!settles && next.every((id, i) => id === ids[i])) return;
    void order.save(
      what,
      next,
      `${source.source.name} is now ${next.indexOf(source.id) + 1} of ${next.length}. Saved.`,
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
    if (event.button !== 0 || order.pending) return;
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
        {tied ? " The first ones are equal now, so the newest upload is used: move one to decide." : ""}
      </p>
      <ol className="grid gap-2" aria-label="Source order">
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
                <div
                  className="ml-auto flex"
                  onClickCapture={(event) => {
                    pressed.current = (event.target as HTMLElement).closest("button");
                  }}
                >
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
              void order.save(
                { id: seriesId, first: true },
                [seriesId, ...list.map((s) => s.id).filter((id) => id !== seriesId)],
                `${source.name} is now first for this work. Saved.`,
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
