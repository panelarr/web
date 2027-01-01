// SPDX-License-Identifier: GPL-3.0-or-later

import { Loader2 } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { errorMessage } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { EXAMPLES, type ExpressionCheck, type ExpressionProblem, VALUES } from "./expressions";

/** The text with the character at `position` (from 1) marked, or a space after its end. */
function Marked({ text, position }: { text: string; position: number }) {
  const characters = [...text];
  const at = Math.min(Math.max(position - 1, 0), characters.length);
  return (
    <code aria-hidden className="block rounded-md bg-muted px-2 py-1 font-mono text-sm break-all whitespace-pre-wrap">
      {characters.slice(0, at).join("")}
      <mark className="rounded-sm bg-destructive px-0.5 text-white">{characters[at] ?? " "}</mark>
      {characters.slice(at + 1).join("")}
    </code>
  );
}

/**
 * The text of a condition, with what the server says about it, examples to start from and
 * the values it can ask about. What was typed is only ever replaced by picking an example,
 * which can be undone.
 */
export function ExpressionField({
  label,
  hint,
  value,
  onChange,
  onSubmit,
  check,
  counted,
  problem,
  examples = EXAMPLES,
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  onChange: (text: string) => void;
  /** Ctrl or ⌘ with Enter. */
  onSubmit?: () => void;
  check: ExpressionCheck;
  /** The sentence for a number of matching works. */
  counted: (count: number) => ReactNode;
  /** What is wrong with the saved text, while it is the one shown. */
  problem?: ExpressionProblem | undefined;
  /** What to offer to start from. */
  examples?: typeof EXAMPLES;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  // What was there before an example, while the example is still there unchanged.
  const [before, setBefore] = useState<{ text: string; example: string }>();
  const wrong = problem ?? (check.state === "invalid" ? check.problem : undefined);
  const show = (position: number) => {
    const start = [...value].slice(0, position - 1).join("").length;
    field.current?.focus();
    field.current?.setSelectionRange(start, start + ([...value.slice(start)][0]?.length ?? 0));
  };
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    onSubmit?.();
  };
  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id}>{label}</Label>
      {hint ? (
        <div id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </div>
      ) : null}
      <Textarea
        ref={field}
        id={id}
        value={value}
        rows={2}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        className="font-mono break-words"
        aria-invalid={wrong ? true : undefined}
        aria-describedby={`${hint ? `${id}-hint ` : ""}${id}-status`}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={keys}
      />
      <div id={`${id}-status`} role="status" className="text-sm">
        {wrong ? (
          <p className="text-destructive">
            {wrong.position ? `At character ${wrong.position}: ` : ""}
            {wrong.message}
          </p>
        ) : check.state === "ok" ? (
          <p className="text-muted-foreground tabular-nums">{counted(check.count)}</p>
        ) : check.state === "checking" ? (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Checking…
          </p>
        ) : check.state === "failed" ? (
          <p className="text-destructive">It couldn't be checked: {errorMessage(check.error)}</p>
        ) : null}
      </div>
      {wrong?.position ? (
        <>
          <Marked text={value} position={wrong.position} />
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto justify-self-start p-0 text-foreground underline"
            onClick={() => show(wrong.position ?? 1)}
          >
            Go to the mistake
          </Button>
        </>
      ) : null}
      {check.state === "failed" ? (
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={check.retry}>
          Try again
        </Button>
      ) : null}
      {before && before.example === value ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-auto max-w-full justify-self-start whitespace-normal"
          onClick={() => {
            onChange(before.text);
            setBefore(undefined);
            field.current?.focus();
          }}
        >
          Put back what I had
        </Button>
      ) : null}
      <fieldset className="grid min-w-0 gap-1">
        <legend className="mb-1 text-sm font-medium">Examples</legend>
        {examples.map(({ label, expression }) => (
          <button
            key={expression}
            type="button"
            className="min-w-0 rounded-md border px-3 py-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
            onClick={() => {
              if (value.trim() && value !== expression) {
                const kept = before && before.example === value ? before.text : value;
                setBefore({ text: kept, example: expression });
              }
              onChange(expression);
            }}
          >
            <span className="block">{label}</span>
            <code className="block font-mono text-xs break-all text-muted-foreground">{expression}</code>
          </button>
        ))}
      </fieldset>
      <details className="min-w-0 text-sm">
        <summary className="cursor-pointer rounded-md py-1 font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          What you can ask about
        </summary>
        <dl className="grid gap-2 pt-2">
          {VALUES.map(([name, meaning]) => (
            <div key={name}>
              <dt className="font-mono text-xs break-all">{name}</dt>
              <dd className="text-xs text-muted-foreground">{meaning}</dd>
            </div>
          ))}
        </dl>
        <p className="pt-2 text-xs text-muted-foreground">The number in brackets is days, from 1 to 3650.</p>
        <p className="pt-2 text-xs text-muted-foreground">
          Join them with <code>&&</code> (and), <code>||</code> (or) and <code>!</code> (not). Compare with{" "}
          <code>==</code>, <code>!=</code>, <code>{"<"}</code>, <code>{">"}</code>.
        </p>
      </details>
    </div>
  );
}
