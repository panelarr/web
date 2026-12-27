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
      <AlertTitle>Joining can't be undone with a button</AlertTitle>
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
  children,
}: {
  title: string;
  description: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  confirm: string;
  pending: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && !disabled) onConfirm();
          }}
        >
          <DialogHeader>
            <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">{description}</DialogDescription>
          </DialogHeader>
          {/* First, so a phone shows it without scrolling. */}
          <CantUndo />
          {children}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || disabled}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Merge aria-hidden />}
              {confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The pair as it is now, wherever it is listed. */
async function findJoin(id: string): Promise<Join | undefined> {
  let token = "";
  do {
    const { data } = await api.GET("/system/joins", {
      params: { query: { state: "open", page_size: 100, ...(token ? { page_token: token } : {}) } },
    });
    const found = data?.joins.find((j) => j.id === id);
    if (found) return found;
    token = data?.next_page_token ?? "";
  } while (token);
  return undefined;
}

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
        send.mutate({
          params: { path: { join_id: shown.id } },
          body: { revision: shown.revision ?? "", ...(held ? { force: true } : {}) },
        });
      }}
      confirm={held ? "Join anyway" : "Join"}
      pending={send.isPending || reading}
      disabled={held && !sure}
    >
      {changed ? (
        <Alert>
          <AlertTriangle aria-hidden />
          <AlertTitle>This pair changed since you looked</AlertTitle>
          <AlertDescription>Nothing was joined. Compare it again, then decide.</AlertDescription>
        </Alert>
      ) : null}
      {send.error && !handled ? <ErrorAlert error={send.error} title="Not joined" /> : null}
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
          <div className="flex items-start gap-2">
            <Checkbox id={checkId} checked={sure} onCheckedChange={(on) => setSure(on === true)} className="mt-0.5" />
            <Label htmlFor={checkId} className="leading-snug font-normal">
              I compared the two: they are the same title
            </Label>
          </div>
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
      {send.error ? <ErrorAlert error={send.error} title="Nothing was queued" /> : null}
    </Confirm>
  );
}

export function AutomaticDialog({
  onClose,
  onConfirm,
  pending,
  error,
}: {
  onClose: () => void;
  onConfirm: () => void;
  pending: boolean;
  error: unknown;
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
      {error ? <ErrorAlert error={error} title="Not turned on" /> : null}
    </Confirm>
  );
}
