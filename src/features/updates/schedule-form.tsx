// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import type { components } from "@/api/schema.gen";
import { Field } from "@/components/form";
import { NativeSelect } from "@/components/native-select";
import { ErrorAlert } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { conditionsText, plural } from "./runs";
import { statusOptions } from "./use-run";

type Settings = components["schemas"]["UpdateSettings"];
type Kind = "reading" | "full";

const settingsOptions = () => $api.queryOptions("get", "/system/updates/settings");

/** The intervals as typed: a field being edited may hold anything. */
type Hours = Record<Kind, string>;

/** What the form holds. */
interface Draft {
  conditions: Settings["conditions"];
  enabled: Record<Kind, boolean>;
  hours: Hours;
}

const toDraft = ({ conditions, reading, full }: Settings): Draft => ({
  conditions,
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
    setDraft(rebase(draft, from, to));
    setChanged(!same(draft, from));
  }
  const { conditions: c, enabled, hours } = draft;
  const setConditions = (conditions: Settings["conditions"]) => setDraft({ ...draft, conditions });
  const save = $api.useMutation("put", "/system/updates/settings", {
    onSuccess: (answer) => {
      queryClient.setQueryData(settingsOptions().queryKey, answer);
      setChanged(false);
      void queryClient.invalidateQueries({ queryKey: statusOptions().queryKey });
      toast.success("Saved.");
    },
  });
  const none = !c.started && !c.not_completed && !c.auto_download;
  // A schedule that is off keeps its saved interval, whatever its field holds.
  const next: Settings = {
    conditions: c,
    reading: { enabled: enabled.reading, interval_hours: interval("reading") },
    full: { enabled: enabled.full, interval_hours: interval("full") },
  };
  function interval(kind: Kind) {
    return hoursError(hours[kind]) ? saved[kind].interval_hours : Number(hours[kind]);
  }
  const invalid = none || (["reading", "full"] as const).some((k) => enabled[k] && hoursError(hours[k]));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!invalid && !save.isPending) save.mutate({ body: next });
  };

  const check = (key: string, label: string, checked: boolean, onChange: (on: boolean) => void, help?: string) => (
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
    check(key, label, c[key], (on) => setConditions({ ...c, [key]: on }), help);
  const schedule = (kind: Kind, label: string) => (
    <div className="grid gap-2">
      {check(kind, label, enabled[kind], (on) => setDraft({ ...draft, enabled: { ...enabled, [kind]: on } }))}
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
            "Series whose new chapters are downloaded automatically, whatever the other two say.",
          )}
          {none ? (
            <p role="alert" className="text-sm text-destructive">
              Turn at least one on, or nothing would be checked.
            </p>
          ) : null}
        </CardContent>
      </Card>
      <p className="rounded-xl border bg-card p-4 text-sm" aria-live="polite">
        {none ? "No condition is on." : meaning(next)}
      </p>
      {changed && !same(draft, toDraft(saved)) ? (
        <p role="alert" className="text-sm text-warning">
          These settings were changed elsewhere while you were editing. Your edits are kept and the rest shows what is
          saved now; check before you save.
        </p>
      ) : null}
      {save.error ? <ErrorAlert error={save.error} title="Not saved" /> : null}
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
