// SPDX-License-Identifier: GPL-3.0-or-later

import { useNavigate } from "@tanstack/react-router";
import { BookOpenCheck, RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import type { components } from "@/api/schema.gen";
import { Button } from "@/components/ui/button";
import { formatClock, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { RunCard } from "./run-card";
import { conditionsText, type UpdateKind } from "./runs";
import { useStartUpdate } from "./use-run";

type Status = components["schemas"]["UpdatesStatus"];

function nextText(at: string | undefined): string {
  if (!at) return "Not scheduled.";
  return new Date(at) <= new Date()
    ? "Scheduled for everyone: due now."
    : `Scheduled for everyone: ${formatRelative(at)} (${formatClock(at)}).`;
}

/** The two buttons that update your own library, and the updates going on. */
export function UpdatePanel({ status, isAdmin }: { status: Status | undefined; isAdmin: boolean }) {
  const navigate = useNavigate();
  const own = status?.active_run;
  const everyone = status?.everyone_run;
  // A run stays on screen after it ended, to show how it went.
  const [ownId, setOwnId] = useState(own?.id);
  const [everyoneId, setEveryoneId] = useState(everyone?.id);
  if (own && own.id !== ownId) setOwnId(own.id);
  if (everyone?.id && everyone.id !== everyoneId) setEveryoneId(everyone.id);
  const start = useStartUpdate(false, (runId, already) => {
    if (!runId) return;
    if (already) void navigate({ to: "/updates/runs/$runId", params: { runId } });
    else setOwnId(runId);
  });
  const busy = start.isPending || Boolean(own);
  // On a phone the feed matters more than the explanations while an update's card is there.
  const short = Boolean(own) || (isAdmin && Boolean(everyone));
  return (
    <div className="mb-4 grid gap-3 md:mb-6">
      <div className="grid gap-3 sm:grid-cols-2">
        <UpdateButton
          kind="reading"
          label="Update what I'm reading"
          next={status?.next_reading_at}
          loaded={Boolean(status)}
          busy={busy}
          short={short}
          onStart={start.mutate}
        >
          {status?.conditions ? conditionsText(status.conditions, "you") : "The series you're reading."}
        </UpdateButton>
        <UpdateButton
          kind="full"
          label="Update everything"
          next={status?.next_full_at}
          loaded={Boolean(status)}
          busy={busy}
          short={short}
          onStart={start.mutate}
        >
          Every series in your library.
        </UpdateButton>
      </div>
      {status?.paused && !own ? (
        <p className="text-sm text-warning">Chapter checks are paused by an admin, so updates stand still.</p>
      ) : null}
      {ownId ? <RunCard key={ownId} id={ownId} initial={own?.id === ownId ? own : undefined} /> : null}
      {everyone && !everyone.id ? (
        <p className="rounded-xl border bg-card p-4 text-sm">An update for everyone is going on.</p>
      ) : null}
      {isAdmin && everyoneId ? <RunCard key={everyoneId} id={everyoneId} /> : null}
    </div>
  );
}

function UpdateButton({
  kind,
  label,
  next,
  loaded,
  busy,
  short,
  onStart,
  children,
}: {
  kind: UpdateKind;
  label: string;
  next: string | undefined;
  loaded: boolean;
  busy: boolean;
  /** Only say the explanation to screen readers, on a phone. */
  short: boolean;
  onStart: (kind: UpdateKind) => void;
  children: string;
}) {
  const id = useId();
  const Icon = kind === "reading" ? BookOpenCheck : RefreshCw;
  return (
    <div className="grid content-start gap-1">
      {/* Not disabled: that would drop the keyboard's focus. */}
      <Button
        variant={kind === "reading" ? "default" : "outline"}
        className="h-auto min-h-9 justify-self-stretch py-2 whitespace-normal aria-disabled:opacity-50"
        aria-describedby={id}
        aria-disabled={busy}
        onClick={() => {
          if (!busy) onStart(kind);
        }}
      >
        <Icon aria-hidden />
        {label}
      </Button>
      <p id={id} className={cn("text-xs text-muted-foreground", short && "max-sm:sr-only")}>
        {children}
        {loaded ? ` ${nextText(next)}` : ""}
      </p>
    </div>
  );
}
