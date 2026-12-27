// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, Merge } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";
import { $api, api } from "@/api/client";
import { isApiError } from "@/api/errors";
import { ErrorAlert } from "@/components/states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { deliberatePress } from "@/lib/deliberate-press";
import { formatNumber } from "@/lib/format";
import { reasonText } from "./reasons";
import type { Join } from "./sides";

export const refreshJoins = (queryClient: ReturnType<typeof useQueryClient>) =>
  queryClient.invalidateQueries({
    predicate: (q) => typeof q.queryKey[1] === "string" && q.queryKey[1].startsWith("/system/joins"),
  });

export const pairs = (n: number) => `${formatNumber(n)} ${n === 1 ? "pair" : "pairs"}`;

/** Said before anything that joins. */
export function CantUndo() {
  return (
    <Alert variant="destructive">
      <AlertTriangle aria-hidden />
      <AlertTitle className="line-clamp-none">Joining can't be undone with a button</AlertTitle>
      <AlertDescription>Back up the database first. Only a backup brings the two titles back.</AlertDescription>
    </Alert>
  );
}

function Confirm({
  title,
  description,
  onClose,
  onConfirm,
  confirm,
  pending,
  disabled,
  check,
  children,
}: {
  title: string;
  description: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  confirm: string;
  pending: boolean;
  disabled?: boolean;
  /** What has to be ticked first: it stays with the buttons, in sight however long the dialog is. */
  check?: ReactNode;
  children?: ReactNode;
}) {
  // There is no trigger for the dialog to give focus back to: it remembers what had it.
  const [opener] = useState(() => document.activeElement);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-h-[85dvh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <div className="grid gap-4">
          <DialogHeader>
            <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">{description}</DialogDescription>
          </DialogHeader>
          {/* First, so a phone shows it without scrolling. */}
          <CantUndo />
          {children}
          <DialogFooter className="sm:flex-wrap">
            {/* Above the buttons on a phone too, where they stack from the bottom up. */}
            {check ? <div className="order-last sm:order-first sm:w-full">{check}</div> : null}
            {/* A double tap's second press can land here while the dialog is still moving into place. */}
            <Button type="button" variant="ghost" onClickCapture={deliberatePress} onClick={onClose}>
              Cancel
            </Button>
            {/* Not a form's submit button: Enter elsewhere in the dialog must not join. */}
            <Button type="button" disabled={pending || disabled} onClickCapture={deliberatePress} onClick={onConfirm}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Merge aria-hidden />}
              {confirm}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The pair as it is now, among the open ones or in another list. */
export async function findJoin(id: string, state: "open" | "joined" = "open"): Promise<Join | undefined> {
  let token = "";
  do {
    const { data } = await api.GET("/system/joins", {
      params: { query: { state, page_size: 100, ...(token ? { page_token: token } : {}) } },
    });
    const found = data?.joins.find((j) => j.id === id);
    if (found) return found;
    token = data?.next_page_token ?? "";
  } while (token);
  return undefined;
}

/** No answer, or none from the server itself: it may have done what was asked. */
export const unanswered = (error: unknown) => !isApiError(error) || error.status < 400 || error.status >= 500;

const line = (side: Join["kept"]) =>
  [
    [side.followers, "follower"],
    [side.chapters, "chapter"],
    [side.files, "file"],
    [side.sources, "source"],
  ]
    .map(([n, word]) => `${formatNumber(Number(n ?? 0))} ${word}${n === 1 ? "" : "s"}`)
    .join(", ");

/**
 * Asks before one pair is joined, about the pair as it was when asked. When the server says it
 * changed, the dialog shows it anew and asks again: nothing is sent without another press.
 */
export function JoinDialog({
  join,
  onClose,
  onQueued,
}: {
  join: Join;
  onClose: () => void;
  onQueued: (taskId: string | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const checkId = useId();
  const [shown, setShown] = useState(join);
  const [changed, setChanged] = useState(false);
  const [sure, setSure] = useState(false);
  const [reading, setReading] = useState(false);
  // After a failure that doesn't say what the server did, whether reading the pair told.
  const [unknown, setUnknown] = useState(false);
  const held = shown.reasons.length > 0;
  const send = $api.useMutation("post", "/system/joins/{join_id}/join", {
    onSuccess: (queued) => {
      void refreshJoins(queryClient);
      toast.success("Queued to be joined.");
      onQueued(queued.task_id);
    },
    onError: async (error) => {
      void refreshJoins(queryClient);
      if (isApiError(error, "pair_changed") || isApiError(error, "pair_held")) {
        setReading(true);
        const fresh = await findJoin(join.id).catch(() => undefined);
        setReading(false);
        if (fresh) {
          setShown(fresh);
          setChanged(true);
          setSure(false);
          return;
        }
        toast.error("This pair changed and is listed anew. Nothing was joined.");
      } else if (unanswered(error)) {
        setReading(true);
        try {
          const now = await findJoin(join.id);
          if (now?.state === "asked") {
            toast.success("Queued to be joined.");
            onQueued(now.task_id);
          } else if (!now) {
            if (!(await findJoin(join.id, "joined"))) setUnknown(true);
            else {
              toast.success("These two are joined.");
              onClose();
            }
          }
        } catch {
          setUnknown(true);
        }
        setReading(false);
        return;
      } else if (isApiError(error, "kept_apart")) {
        toast.error("The two are kept apart. Nothing was joined.");
      } else if (isApiError(error, "already_joined")) {
        toast.info("These two are joined already.");
      } else if (isApiError(error, "not_found")) {
        toast.error("This pair isn't listed any more. Nothing was joined.");
      } else return;
      onClose();
    },
  });
  const handled = ["pair_changed", "pair_held", "kept_apart", "already_joined", "not_found"].some((code) =>
    isApiError(send.error, code),
  );
  return (
    <Confirm
      title={held ? "Join in spite of the reasons against it?" : "Join these two titles?"}
      description={
        <>
          “{shown.joined.title}” becomes part of “{shown.kept.title}”, which stays. Libraries, reading, chapters and
          files of both are kept on that one.
        </>
      }
      onClose={onClose}
      onConfirm={() => {
        setChanged(false);
        setUnknown(false);
        send.mutate({
          params: { path: { join_id: shown.id } },
          body: { revision: shown.revision ?? "", ...(held ? { force: true } : {}) },
        });
      }}
      confirm={held ? "Join anyway" : "Join"}
      pending={send.isPending || reading}
      disabled={held && !sure}
      check={
        held ? (
          <div className="flex items-start gap-2">
            <Checkbox id={checkId} checked={sure} onCheckedChange={(on) => setSure(on === true)} className="mt-0.5" />
            <Label htmlFor={checkId} className="leading-snug font-normal">
              I compared the two: they are the same title
            </Label>
          </div>
        ) : null
      }
    >
      {changed ? (
        <Alert>
          <AlertTriangle aria-hidden />
          <AlertTitle className="line-clamp-none">This pair changed since you looked</AlertTitle>
          <AlertDescription>Nothing was joined. Compare it again, then decide.</AlertDescription>
        </Alert>
      ) : null}
      {send.error && !handled && !reading ? (
        <ErrorAlert error={send.error} title={unknown ? "No answer: it may have been queued" : "Not joined"} />
      ) : null}
      <dl className="grid gap-2 text-sm [overflow-wrap:anywhere]">
        <div>
          <dt className="font-medium">Stays: {shown.kept.title}</dt>
          <dd className="text-muted-foreground">{line(shown.kept)}</dd>
        </div>
        <div>
          <dt className="font-medium">Joins it: {shown.joined.title}</dt>
          <dd className="text-muted-foreground">{line(shown.joined)}</dd>
        </div>
      </dl>
      {held ? (
        <>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {shown.reasons.map((reason) => (
              <li key={reason}>{reasonText(reason)}</li>
            ))}
          </ul>
          <p className="text-sm">
            If they aren't the same, their chapters and what people have read of them get mixed up.
          </p>
        </>
      ) : null}
    </Confirm>
  );
}

export function JoinSafeDialog({
  count,
  asOf,
  onClose,
  onQueued,
}: {
  count: number;
  /** The list the number is from: pairs found or changed since are left out. */
  asOf: string;
  onClose: () => void;
  onQueued: (taskId: string | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const send = $api.useMutation("post", "/system/joins/join-safe", {
    onSuccess: ({ queued, task_id }) => {
      void refreshJoins(queryClient);
      toast.success(
        queued === 0
          ? "Nothing left to join."
          : `${pairs(queued)} queued to be joined${queued > count ? ", including ones the automatic setting had queued" : ""}.`,
      );
      onQueued(task_id);
    },
    onError: () => void refreshJoins(queryClient),
  });
  return (
    <Confirm
      title={`Join ${count === 1 ? "the safe pair" : `all ${formatNumber(count)} safe pairs`}?`}
      description="Pairs with nothing against them, one after the other. Each is looked at again at its turn; one that changed stays. Ones found since you opened this list aren't included."
      onClose={onClose}
      onConfirm={() => send.mutate({ body: { found_before: asOf } })}
      confirm={`Join ${pairs(count)}`}
      pending={send.isPending}
    >
      {send.error ? (
        <ErrorAlert
          error={send.error}
          title={unanswered(send.error) ? "No answer: the pairs may have been queued" : "Nothing was queued"}
        />
      ) : null}
    </Confirm>
  );
}

export function AutomaticDialog({
  onClose,
  onConfirm,
  pending,
  problem,
}: {
  onClose: () => void;
  onConfirm: () => void;
  pending: boolean;
  problem: ReactNode;
}) {
  return (
    <Confirm
      title="Join safe pairs automatically?"
      description="Safe pairs, those listed now and those found later, are joined without asking, one at a time. Pairs with a reason against them still wait for you."
      onClose={onClose}
      onConfirm={onConfirm}
      confirm="Turn on"
      pending={pending}
    >
      {problem}
    </Confirm>
  );
}

/** Before a pair kept apart is let go while safe pairs are joined without asking. */
export function TakeBackDialog({
  join,
  automatic,
  onClose,
  onConfirm,
  pending,
}: {
  join: Join;
  /** Unset when the setting couldn't be read. */
  automatic: boolean | undefined;
  onClose: () => void;
  onConfirm: () => void;
  pending: boolean;
}) {
  return (
    <Confirm
      title="Stop keeping these two apart?"
      description={
        <>
          {automatic
            ? "Joining automatically is on, so "
            : "It isn't known whether joining automatically is on. If it is, "}
          “{join.joined.title}” may then be joined into “{join.kept.title}” by itself, without asking again.
        </>
      }
      onClose={onClose}
      onConfirm={onConfirm}
      confirm="Stop keeping apart"
      pending={pending}
    />
  );
}
