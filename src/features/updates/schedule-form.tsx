// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { isApiError } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { Field } from "@/components/form";
import { NativeSelect } from "@/components/native-select";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ExpressionField } from "@/features/library/expression-field";
import {
  expressionProblem,
  UPDATE_EXAMPLES,
  useExpressionCheck,
  useExpressionSupport,
} from "@/features/library/expressions";
import { conditionsText, plural } from "./runs";
import { statusOptions } from "./use-run";

type Settings = components["schemas"]["UpdateSettings"];
type Kind = "reading" | "full";

const DOCS = "https://github.com/panelarr/server/blob/main/docs/expressions.md#in-the-conditions-of-an-update";

// With the same `{}` as the page's query: without it the key differs, and a saved answer is lost.
const settingsOptions = () => $api.queryOptions("get", "/system/updates/settings", {});

/** The intervals as typed: a field being edited may hold anything. */
type Hours = Record<Kind, string>;

/** What the form holds. */
interface Draft {
  /** The condition as typed; "" for none. */
  expression: string;
  conditions: Settings["conditions"];
  enabled: Record<Kind, boolean>;
  hours: Hours;
}

const toDraft = ({ conditions, reading, full }: Settings): Draft => ({
  conditions,
  expression: conditions.expression ?? "",
  enabled: { reading: reading.enabled, full: full.enabled },
  hours: { reading: String(reading.interval_hours), full: String(full.interval_hours) },
});

/** What was edited keeps the edit; the rest takes what is saved now. */
function rebase(draft: Draft, from: Draft, to: Draft): Draft {
  const keep = <T,>(mine: T, old: T, now: T) => (mine === old ? now : mine);
  const c = draft.conditions;
  const [a, b] = [from.conditions, to.conditions];
  const both = <T,>(pick: (d: Draft) => T) => keep(pick(draft), pick(from), pick(to));
  return {
    expression: both((d) => d.expression),
    conditions: {
      match: keep(c.match, a.match, b.match),
      started: keep(c.started, a.started, b.started),
      not_completed: keep(c.not_completed, a.not_completed, b.not_completed),
      auto_download: keep(c.auto_download, a.auto_download, b.auto_download),
    },
    enabled: { reading: both((d) => d.enabled.reading), full: both((d) => d.enabled.full) },
    hours: { reading: both((d) => d.hours.reading), full: both((d) => d.hours.full) },
  };
}

const same = (a: Draft, b: Draft) => JSON.stringify(rebase(a, a, b)) === JSON.stringify(a);

function hoursError(text: string): string | undefined {
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 168 ? undefined : "A whole number of hours, from 1 to 168 (7 days).";
}

/** "Every 6 hours, Panelarr checks … ." */
export function meaning(settings: Settings): string {
  const { reading, full, conditions } = settings;
  const which = conditionsText(conditions, "anyone").replace(/^./, (c) => c.toLowerCase());
  const every = (hours: number) => (hours === 1 ? "Every hour" : `Every ${plural(hours, "hour")}`);
  return [
    reading.enabled
      ? `${every(reading.interval_hours)}, Panelarr checks ${which}`
      : "The update of what's being read doesn't run by itself.",
    full.enabled
      ? `${every(full.interval_hours)}, it checks every series in anyone's library.`
      : "The update of everything doesn't run by itself.",
  ].join(" ");
}

export function ScheduleForm({ saved }: { saved: Settings }) {
  const id = useId();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => toDraft(saved));
  // Another admin's change, once read, replaces what wasn't edited here. Without that, Save,
  // which sends everything, would undo it.
  const [seen, setSeen] = useState(saved);
  const [changed, setChanged] = useState(false);
  if (seen !== saved) {
    setSeen(saved);
    const [from, to] = [toDraft(seen), toDraft(saved)];
    const next = rebase(draft, from, to);
    setDraft(next);
    // Only when something was saved meanwhile, and what was edited here still differs from it:
    // the answer to this form's own save is no news.
    if (!same(from, to)) setChanged(!same(next, to));
  }
  const { conditions: c, enabled, hours, expression } = draft;
  // A server from before expressions gets no field for them.
  const conditions = useExpressionSupport(true);
  const check = useExpressionCheck(expression, conditions === true);
  const stored = saved.conditions.expression ?? "";
  const edited = conditions === true && expression !== stored;
  const [advanced, setAdvanced] = useState(() => stored !== "");
  const setConditions = (conditions: Settings["conditions"]) => setDraft({ ...draft, conditions });
  const save = $api.useMutation("put", "/system/updates/settings", {
    onSuccess: (answer) => {
      queryClient.setQueryData(settingsOptions().queryKey, answer);
      setChanged(false);
      void queryClient.invalidateQueries({ queryKey: statusOptions().queryKey });
      toast.success("Saved.");
    },
  });
  // The condition alone can choose.
  const which = conditions === true ? expression : stored;
  const none = !c.started && !c.not_completed && !c.auto_download && which.trim() === "";
  // What is wrong with the saved one, as long as it is the one shown.
  const broken = edited ? undefined : saved.expression_error;
  // A schedule that is off keeps its saved interval, whatever its field holds.
  // The condition is sent only when it was changed ("" removes it): left out, the server keeps it.
  const { expression: _, ...booleans } = c;
  const next: Settings = {
    conditions: edited ? { ...booleans, expression: which.trim() ? which : "" } : booleans,
    reading: { enabled: enabled.reading, interval_hours: interval("reading") },
    full: { enabled: enabled.full, interval_hours: interval("full") },
  };
  function interval(kind: Kind) {
    return hoursError(hours[kind]) ? saved[kind].interval_hours : Number(hours[kind]);
  }
  // One the server couldn't check (a lost connection) is left to it to refuse.
  const unchecked = edited && which.trim() !== "" && (check.state === "invalid" || check.state === "checking");
  const invalid = none || unchecked || (["reading", "full"] as const).some((k) => enabled[k] && hoursError(hours[k]));
  // A refusal of the condition, said without the name of the field it was sent in.
  const refusal =
    isApiError(save.error) && save.error.fieldErrors.some((e) => e.field.endsWith("expression"))
      ? expressionProblem(save.error)
      : undefined;
  const rejected = refusal !== undefined && save.variables?.body.conditions.expression === next.conditions.expression;
  // The sentence below is read out when it changes, so it names a condition only once the server
  // took it, or couldn't be asked: not each letter typed, nor a mistake as if it counted.
  const taken = !edited || check.state === "ok" || check.state === "failed";
  const [accepted, setAccepted] = useState(stored);
  // One the server refused at Save doesn't count either: what is saved still does.
  const counting = rejected ? stored : taken ? which : accepted;
  if (accepted !== counting) setAccepted(counting);
  const summarised = which.trim() === "" ? "" : counting.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (invalid || save.isPending) return;
    // The form shows what is sent, so that the saved answer doesn't differ from it.
    const sent = { reading: String(next.reading.interval_hours), full: String(next.full.interval_hours) };
    setDraft({ ...draft, expression: which.trim() ? expression : "", hours: sent });
    save.mutate({ body: next });
  };

  const tick = (key: string, label: string, checked: boolean, onChange: (on: boolean) => void, help?: string) => (
    <div className="flex items-start gap-3">
      <Checkbox
        id={`${id}-${key}`}
        checked={checked}
        onCheckedChange={(on) => onChange(on === true)}
        aria-describedby={help ? `${id}-${key}-help` : undefined}
        className="mt-0.5"
      />
      <div className="grid gap-1">
        <Label htmlFor={`${id}-${key}`}>{label}</Label>
        {help ? (
          <p id={`${id}-${key}-help`} className="text-sm text-muted-foreground">
            {help}
          </p>
        ) : null}
      </div>
    </div>
  );
  const condition = (key: "started" | "not_completed" | "auto_download", label: string, help: string) =>
    tick(key, label, c[key], (on) => setConditions({ ...c, [key]: on }), help);
  const schedule = (kind: Kind, label: string) => (
    <div className="grid gap-2">
      {tick(kind, label, enabled[kind], (on) => setDraft({ ...draft, enabled: { ...enabled, [kind]: on } }))}
      <Field
        label={`Hours between ${kind === "reading" ? "updates of what's being read" : "updates of everything"}`}
        error={enabled[kind] ? hoursError(hours[kind]) : undefined}
        className="ml-7"
      >
        {(aria) => (
          <Input
            {...aria}
            type="number"
            inputMode="numeric"
            min={1}
            max={168}
            className="w-28"
            disabled={!enabled[kind]}
            value={hours[kind]}
            onChange={(e) => setDraft({ ...draft, hours: { ...hours, [kind]: e.target.value } })}
          />
        )}
      </Field>
    </div>
  );

  return (
    <form className="grid max-w-2xl gap-4" onSubmit={submit} noValidate>
      <Card>
        <CardHeader>
          <CardTitle>Schedule</CardTitle>
          <CardDescription>Updates for everyone's library. The shortest interval is 1 hour.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {schedule("reading", "Update what's being read")}
          {schedule("full", "Update everything")}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>What counts as being read</CardTitle>
          <CardDescription>Also used when people update what they are reading.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {condition("started", "Started", "The person opened a chapter or marked one read.")}
          {condition(
            "not_completed",
            "Not completed",
            "The publication isn't completed or cancelled. An unknown status counts as not completed.",
          )}
          <Field label="When both are on">
            {(aria) => (
              <NativeSelect
                {...aria}
                value={c.match}
                disabled={!(c.started && c.not_completed)}
                onChange={(e) => setConditions({ ...c, match: e.target.value as "all" | "any" })}
              >
                <option value="all">All: a series must be both</option>
                <option value="any">Any: one of the two is enough</option>
              </NativeSelect>
            )}
          </Field>
          {condition(
            "auto_download",
            "Also automatic downloads",
            `Series whose new chapters are downloaded automatically, whatever the other two say.${
              conditions === true && which.trim() ? " The condition below applies to these too." : ""
            }`,
          )}
          {conditions === true ? (
            <details className="min-w-0" open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
              <summary className="cursor-pointer rounded-md py-1 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
                Advanced: a condition{stored ? " (in use)" : ""}
              </summary>
              {advanced ? (
                <div className="grid gap-2 pt-3">
                  <ExpressionField
                    label="Must be true as well"
                    examples={UPDATE_EXAMPLES}
                    hint={
                      <>
                        <p className="pb-1 text-sm text-foreground">
                          {enabled.full
                            ? "Series this leaves out aren't checked by the frequent update. Their new chapters are found only by the full update."
                            : "Series this leaves out aren't checked by the frequent update, and the full update is off, so their new chapters won't be found."}
                        </p>
                        The condition looks at everybody's reading: it is asked for each person who has a series, with
                        their own numbers, so trying one can tell you how far somebody has read.{" "}
                        <a className="underline underline-offset-4" href={DOCS} target="_blank" rel="noreferrer">
                          Conditions in updates<span className="sr-only"> (opens a new tab)</span>
                        </a>
                      </>
                    }
                    value={expression}
                    onChange={(text) => setDraft({ ...draft, expression: text })}
                    check={check}
                    problem={broken}
                    counted={(count) =>
                      count === 0 ? (
                        <span className="text-warning">
                          No work in your own library matches. If that is so for everyone, the frequent update checks
                          nothing.
                        </span>
                      ) : (
                        `${plural(count, "work")} in your own library ${count === 1 ? "matches" : "match"}.`
                      )
                    }
                  />
                  {broken ? (
                    <p className="text-sm text-warning">
                      Until it is corrected or removed, no update of what's being read starts.
                    </p>
                  ) : null}
                  {stored && expression ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="justify-self-start"
                      onClick={() => setDraft({ ...draft, expression: "" })}
                    >
                      Remove condition
                    </Button>
                  ) : null}
                  {stored && !expression ? (
                    <p className="text-sm text-muted-foreground">Save to remove the condition.</p>
                  ) : null}
                </div>
              ) : null}
            </details>
          ) : null}
          {none ? (
            <p role="alert" className="text-sm text-destructive">
              Turn at least one on, or nothing would be checked.
            </p>
          ) : null}
        </CardContent>
      </Card>
      <p className="rounded-xl border bg-card p-4 text-sm" aria-live="polite">
        {none ? "No condition is on." : meaning({ ...next, conditions: { ...booleans, expression: summarised } })}
      </p>
      {changed && !same(draft, toDraft(saved)) ? (
        <p role="alert" className="text-sm text-warning">
          These settings were changed elsewhere while you were editing. Your edits are kept and the rest shows what is
          saved now; check before you save.
        </p>
      ) : null}
      {unchecked && !advanced ? (
        <p className="text-sm text-destructive">The condition under Advanced isn't ready to save.</p>
      ) : null}
      {save.error ? (
        <ErrorAlert error={refusal ? new Error(`The condition: ${refusal.message}`) : save.error} title="Not saved" />
      ) : null}
      <Button
        type="submit"
        className="justify-self-start aria-disabled:opacity-50"
        aria-disabled={invalid || save.isPending}
      >
        {save.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
        Save
      </Button>
    </form>
  );
}
