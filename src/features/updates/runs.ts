// SPDX-License-Identifier: GPL-3.0-or-later

import type { components } from "@/api/schema.gen";
import { formatNumber } from "@/lib/format";

type S = components["schemas"];
export type UpdateRun = S["UpdateRun"];
export type UpdateKind = S["UpdateKind"];
export type ItemState = S["UpdateRunItemState"];
export type Conditions = S["UpdateConditions"];

export function runTitle(run: Pick<UpdateRun, "kind" | "everyone">): string {
  if (run.everyone) return run.kind === "full" ? "Full update for everyone" : "Reading update for everyone";
  return run.kind === "full" ? "Your full update" : "Your reading update";
}

export const RUN_STATE: Record<UpdateRun["state"], string> = {
  running: "Running",
  finished: "Finished",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

/** In the order the filters show them: what needs a look first. */
export const ITEM_STATES: readonly ItemState[] = [
  "failed",
  "waiting",
  "checking",
  "queued",
  "done",
  "skipped",
  "cancelled",
];

export const ITEM_STATE: Record<ItemState, string> = {
  failed: "Failed",
  waiting: "Waiting",
  checking: "Checking",
  queued: "Queued",
  done: "Done",
  skipped: "Skipped",
  cancelled: "Cancelled",
};

/** How far a run got: a series that is waiting no longer holds it open, a cancelled one wasn't checked. */
export function percent({ counts }: Pick<UpdateRun, "counts">): number {
  const settled = counts.total - counts.queued - counts.checking - counts.cancelled;
  return counts.total ? Math.floor((settled * 100) / counts.total) : 100;
}

/** "1 new chapter", "1,200 new chapters". */
export const plural = (n: number, one: string, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/** "12 of 80 series checked · 3 new chapters · 1 failed · 2 waiting". */
export function countsText(run: UpdateRun): string {
  const { counts: c, state } = run;
  if (state === "skipped" && run.expression_error) {
    return "Nothing was checked: the condition for what's being read can't be used.";
  }
  if (state === "skipped") return "Nothing was checked: another update for everyone was going on.";
  if (c.total === 0) return "There was nothing to check.";
  return [
    `${formatNumber(c.done + c.failed + c.skipped)} of ${formatNumber(c.total)} series checked`,
    plural(c.new_chapters, "new chapter"),
    c.failed ? `${formatNumber(c.failed)} failed` : "",
    c.waiting ? `${formatNumber(c.waiting)} waiting` : "",
    c.cancelled ? `${formatNumber(c.cancelled)} cancelled` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The same in one line of a phone: "12 of 80 checked · 3 new · 1 failed · 2 waiting". */
export function shortCountsText(run: UpdateRun): string {
  const { counts: c, state } = run;
  if (state === "skipped" || c.total === 0) return countsText(run);
  return [
    `${formatNumber(c.done + c.failed + c.skipped)} of ${formatNumber(c.total)} checked`,
    `${formatNumber(c.new_chapters)} new`,
    c.failed ? `${formatNumber(c.failed)} failed` : "",
    c.waiting ? `${formatNumber(c.waiting)} waiting` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What a reading update checks, in words. `who` is whose reading counts. */
export function conditionsText(c: Conditions, who: "you" | "anyone"): string {
  const started = who === "you" ? "you have started" : "someone has started";
  const open = "whose publication isn't completed or cancelled";
  const parts: string[] = [];
  if (c.started && c.not_completed) {
    parts.push(c.match === "all" ? `series that ${started} and ${open}` : `series that ${started}, series ${open}`);
  } else if (c.started) parts.push(`series that ${started}`);
  else if (c.not_completed) parts.push(`series ${open}`);
  if (c.auto_download) parts.push("series whose new chapters are downloaded automatically");
  const text = parts.join(", and ");
  const sentence = text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}.` : "";
  // Only admins are sent the expression. For others, with everything else off, it alone chooses.
  if (!c.expression) return sentence || "Series that an admin's condition selects.";
  return sentence
    ? `${sentence} Of those, only series for which ${c.expression} is true.`
    : `Series for which ${c.expression} is true.`;
}
