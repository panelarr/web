// SPDX-License-Identifier: GPL-3.0-or-later

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { ExpressionField } from "./expression-field";
import { useExpressionCheck } from "./expressions";

/**
 * A view's condition, under "Advanced": tried while typed, and saved only when asked for and
 * the server accepted it, so a mistake leaves the one in use as it is.
 */
export function ConditionSection({
  open,
  onOpenChange,
  saved,
  draft,
  total,
  onDraft,
  onSave,
  reveal,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The condition in use. */
  saved: string;
  /** What was typed and isn't in use. */
  draft: string | undefined;
  /** How many works the library has. */
  total: number;
  onDraft: (text: string | undefined) => void;
  onSave: (expression: string) => void;
  /** The sheet was opened to get here: focus and scroll to this part. */
  reveal: boolean;
}) {
  const heading = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!reveal) return;
    // The focus stays here: the sheet only takes it when nothing inside has it.
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView?.({ block: "start" });
  }, [reveal]);
  const value = draft ?? saved;
  const check = useExpressionCheck(value, open);
  const changed = value.trim() !== "" && value !== saved;
  const ready = changed && check.state === "ok";
  const save = () => {
    if (ready) onSave(value);
  };
  return (
    <details
      className="min-w-0"
      open={open}
      onToggle={(e) => {
        if (e.currentTarget.open !== open) onOpenChange(e.currentTarget.open);
      }}
    >
      <summary
        ref={heading}
        className="cursor-pointer rounded-md py-1 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        Advanced: a condition{saved ? " (in use)" : ""}
      </summary>
      {open ? (
        <div className="grid min-w-0 gap-3 pt-3">
          <ExpressionField
            label="Show only works for which this is true"
            value={value}
            onChange={(text) => onDraft(text === saved ? undefined : text)}
            onSubmit={save}
            check={check}
            counted={(count) => `${count} of ${total} works match.`}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" className="aria-disabled:opacity-50" aria-disabled={!ready} onClick={save}>
              Use this condition
            </Button>
            {saved ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  // The text stays in the field, to be changed or used again.
                  onDraft(value.trim() ? value : saved);
                  onSave("");
                }}
              >
                Remove condition
              </Button>
            ) : null}
            {changed ? <p className="text-xs text-muted-foreground">Not in use yet.</p> : null}
            {saved && !value.trim() ? (
              <p className="text-xs text-muted-foreground">Still in use: Remove condition takes it off.</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </details>
  );
}
