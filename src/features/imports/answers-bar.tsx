// SPDX-License-Identifier: GPL-3.0-or-later

import { useBlocker } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { useRef } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatNumber } from "@/lib/format";
import type { AnswerStore, Pick } from "./answers";
import { appliesAtOnce, countItems, type Import, plural } from "./imports";

/** How many refused answers are named. */
const NAMED = 3;

/**
 * The answers the server doesn't have: picked ones waiting to be saved (after an import was
 * applied, saving them adds works) and refused ones. It stays in reach on every tab.
 */
export function AnswersBar({
  item,
  store,
  picks,
}: {
  item: Import;
  store: AnswerStore;
  picks: ReadonlyMap<number, Pick>;
}) {
  const atOnce = appliesAtOnce(item);
  const all = [...picks.values()];
  const picked = all.filter((p) => p.status === "picked");
  const failed = [...picks].filter(([, p]) => p.status === "failed");
  const saving = all.filter((p) => p.status === "saving").length;
  const doubt = failed.some(([idx]) => store.inDoubt(idx));
  const busy = store.busy();
  const bar = useRef<HTMLElement>(null);
  // The same reason once, with the titles it holds for.
  const reasons = new Map<string | undefined, string[]>();
  for (const [, p] of failed) reasons.set(p.error, [...(reasons.get(p.error) ?? []), p.title]);
  if (picked.length === 0 && failed.length === 0 && !busy) return null;
  const adds = atOnce ? picked.filter((p) => p.want.entryId).length : 0;
  const send = async () => {
    const { resolved, skipped, refused } = await store.sendPicked();
    const parts = [
      resolved > 0
        ? atOnce
          ? `imported ${countItems(item, resolved)} into your library`
          : `chose ${countItems(item, resolved)}`
        : "",
      skipped > 0 ? `skipped ${formatNumber(skipped)}` : "",
      refused > 0 ? `${formatNumber(refused)} refused` : "",
    ].filter(Boolean);
    const held = store.waiting();
    if (held > 0) parts.push(`${formatNumber(held)} held up by a busy source`);
    const text = parts.join(", ");
    const kind = refused > 0 ? "warning" : held > 0 ? "info" : "success";
    if (text) toast[kind](`${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
  };
  return (
    // Above the phone's bottom bar, and in reach however far down the page is.
    <section
      ref={bar}
      tabIndex={-1}
      aria-label="Your answers"
      className="sticky bottom-[calc(var(--bottom-nav-h)+env(safe-area-inset-bottom)+0.5rem)] z-20 grid gap-2 rounded-xl border bg-card p-3 shadow-lg md:bottom-4"
    >
      {busy ? (
        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 basis-40 text-sm font-medium" role="status">
              {busy.stopping
                ? "Stopping…"
                : `A source is busy: sending ${plural(busy.left, "answer")} again${
                    busy.total > busy.left
                      ? ` (${formatNumber(busy.total - busy.left)} of ${formatNumber(busy.total)} done)`
                      : ""
                  }…`}
            </p>
            {busy.stopping ? null : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  // The button goes away with what it stops: the focus stays on the answers.
                  bar.current?.focus();
                  store.stop();
                }}
              >
                Stop
              </Button>
            )}
          </div>
          <Progress
            value={Math.round(((busy.total - busy.left) / busy.total) * 100)}
            aria-label="Sending answers again"
          />
        </div>
      ) : null}
      {failed.length > 0 ? (
        <div role="alert" className="grid gap-1 text-sm text-destructive [overflow-wrap:anywhere]">
          <p className="font-medium">
            {plural(failed.length, "answer")}{" "}
            {doubt ? (failed.length === 1 ? "may not be saved" : "may not all be saved") : "couldn't be saved"}
          </p>
          <ul className="text-xs">
            {[...reasons].slice(0, NAMED).map(([reason, held]) => (
              <li key={reason}>
                {held.slice(0, NAMED).join(", ")}
                {held.length > NAMED ? ` and ${formatNumber(held.length - NAMED)} more` : ""}: {reason}
              </li>
            ))}
            {reasons.size > NAMED ? <li>and other reasons</li> : null}
          </ul>
        </div>
      ) : null}
      {adds > 0 ? (
        <p className="text-sm">
          This import was applied already: saving brings {countItems(item, adds)} into your library at once, with no
          undo.
        </p>
      ) : null}
      <div className={picked.length === 0 && failed.length === 0 ? "hidden" : "flex flex-wrap items-center gap-2"}>
        <p className="min-w-0 flex-1 text-sm font-medium">
          {picked.length > 0 ? `${plural(picked.length, "answer")} not saved yet` : ""}
        </p>
        <Button
          variant="ghost"
          size="sm"
          disabled={saving > 0}
          onClick={() => {
            store.discardUnsent();
            void store.check();
          }}
        >
          Discard
        </Button>
        {failed.length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => store.retry(!atOnce)}>
            Try again
          </Button>
        ) : null}
        {picked.length > 0 ? (
          <Button
            size="sm"
            // Large text on a small phone: the words wrap, the page doesn't widen.
            className="h-auto min-h-8 max-w-full py-1.5 whitespace-normal"
            disabled={saving > 0}
            onClick={() => void send()}
          >
            {saving > 0 ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {adds > 0 ? `Add ${countItems(item, adds)} to library` : "Save answers"}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/** Asks before leaving the import with answers the server doesn't have. */
export function LeaveGuard({ store }: { store: AnswerStore }) {
  const blocker = useBlocker({
    // Tabs only change the search; the answers stay on the page.
    shouldBlockFn: ({ current, next }) => current.pathname !== next.pathname && store.unsent() > 0,
    // The store warns before a reload itself, on every page.
    enableBeforeUnload: false,
    withResolver: true,
  });
  return (
    <AlertDialog open={blocker.status === "blocked"}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave with unsaved answers?</AlertDialogTitle>
          <AlertDialogDescription>
            {plural(store.unsent(), "answer")} of this import {store.unsent() === 1 ? "isn't" : "aren't"} saved. They
            are kept until you reload or close the app.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => blocker.reset?.()}>Stay</AlertDialogCancel>
          <AlertDialogAction onClick={() => blocker.proceed?.()}>Leave</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
