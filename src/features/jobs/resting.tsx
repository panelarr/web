// SPDX-License-Identifier: GPL-3.0-or-later

// Work that rests because its source keeps failing (`QueueState.resting`, admins only).

import { Hourglass } from "lucide-react";
import { useId } from "react";
import { $api } from "@/api/client";
import type { components } from "@/api/schema.gen";
import { formatClock, formatDateTime, formatNumber } from "@/lib/format";

export type QueueRest = components["schemas"]["QueueRest"];

const WORK: Record<string, { title: string; one: string; many: string }> = {
  "update.series": { title: "Chapter checks", one: "check", many: "checks" },
  "match.source": { title: "Searches", one: "search", many: "searches" },
};

/** "This source keeps failing. Panelarr tries again at 14:05; 312 checks wait for it." */
export function restText(rest: QueueRest, now: Date = new Date()): string {
  const { one, many } = WORK[rest.kind] ?? { one: "task", many: "tasks" };
  // The server leaves a time that has passed where it is, for example while that kind of work is paused.
  const next = !rest.next_try_at
    ? "is trying it again now"
    : new Date(rest.next_try_at) <= now
      ? "tries again as soon as it can"
      : `tries again at ${formatClock(rest.next_try_at, now)}`;
  const waiting =
    rest.waiting === 0
      ? `no ${many} wait`
      : `${formatNumber(rest.waiting)} ${rest.waiting === 1 ? `${one} waits` : `${many} wait`}`;
  return `This source keeps failing. Panelarr ${next}; ${waiting} for it.`;
}

export function RestingSources({ rests }: { rests: readonly QueueRest[] }) {
  const heading = useId();
  const sources = $api.useQuery("get", "/sources", { params: { query: { all: true } } }, { enabled: rests.length > 0 });
  if (rests.length === 0) return null;
  return (
    <section aria-labelledby={heading} className="mb-8 grid gap-2">
      <h2 id={heading} className="text-lg font-semibold">
        Sources that keep failing
      </h2>
      <p className="text-sm text-muted-foreground">A check or search you start yourself is still tried right away.</p>
      <ul className="divide-y rounded-xl border bg-card">
        {rests.map((rest) => (
          <li key={`${rest.kind} ${rest.limit_key}`} className="grid gap-1 px-4 py-3 [overflow-wrap:anywhere]">
            <p className="flex items-center gap-2 font-medium">
              <Hourglass className="size-4 shrink-0 text-warning" aria-hidden />
              <span className="min-w-0">
                {sources.data?.sources.find((s) => s.id === rest.source_id)?.name ?? rest.source_id ?? rest.limit_key}
                {" · "}
                {WORK[rest.kind]?.title ?? rest.kind}
              </span>
            </p>
            <p className="text-sm">{restText(rest)}</p>
            <p className="text-xs text-muted-foreground">
              Since {formatDateTime(rest.since)}. Last error: {rest.reason}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
