// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useId, useRef, useState } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import { formatDate, formatNumber } from "@/lib/format";
import { type AnswerStore, type Choice, choiceOf, isSkip, type Pick } from "./answers";
import { ChooseDialog } from "./choose-dialog";
import {
  appliesAtOnce,
  canChoose,
  type Import,
  type ImportItem,
  isList,
  isRunning,
  isUnfinishedList,
  plural,
  RESULT_LABELS,
} from "./imports";
import { Match } from "./match";

const muted = "mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]";

/** The server's own warning about a number that is too high; the page says it once. */
const SERVER_WARNING = "highest chapter Panelarr knows";

export function ItemRow({
  item,
  row,
  askable,
  pick,
  onAnswer,
  store,
}: {
  item: Import;
  row: ImportItem;
  /** Whether this list of rows takes answers. */
  askable: boolean;
  pick: Pick | undefined;
  onAnswer: (answer: Choice | undefined) => void;
  store: AnswerStore;
}) {
  const [choosing, setChoosing] = useState(false);
  const list = isList(item);
  const details = row.list;
  const running = isRunning(item.state);
  const onItsWay = pick?.status === "saving" || pick?.status === "waiting";
  // A choice saved after apply added the series: rows read before that don't say so yet.
  const added = pick?.status === "saved" && !!pick.want.entryId && appliesAtOnce(item);
  const locked = added ? "added" : store.locked(row.idx) ? "sending" : undefined;
  const choosable = canChoose(row) && !running;
  const answerable = askable && choosable && !row.result;
  // What the title gets as far as the page knows: a saved answer is newer than the row.
  const now = pick && pick.status !== "failed" ? pick.want : (pick?.had ?? choiceOf(row));
  const skipped = now !== undefined && isSkip(now);
  // A matched title (also a skipped one) shows its work, and can be changed until it's applied.
  const matched = row.outcome === "ready" || row.outcome === "in_library" || row.outcome === "source_missing";
  const entryId = matched ? (now?.entryId ?? row.entry_id) : undefined;
  const changeable = matched && !running && !added && (!row.result || row.result === "skipped");
  // Skipped, a series can't go back to the work it has no catalogue entry for.
  const noEntry = matched && !row.entry_id && !!row.work_id;
  const [leaving, setLeaving] = useState(false);
  // Skipping takes away or disables the button that was pressed: the focus stays on the row.
  const body = useRef<HTMLDivElement>(null);
  const confirmed = useRef(false);
  const skip = () => {
    confirmed.current = true;
    store.answer(row, {}, true);
    body.current?.focus();
  };
  const unfinished = isUnfinishedList(item);
  const summary = [
    ...(list
      ? [
          details?.authors?.join(", "),
          details?.year ? String(details.year) : "",
          details?.type ? label(TYPE_LABELS, details.type) : "",
        ]
      : [row.source_name || "Unknown source"]),
    !list || row.chapters_read > 0 ? `${plural(row.chapters_read, "chapter")} read` : "",
    row.bookmarks > 0 ? plural(row.bookmarks, "bookmark") : "",
    row.outcome === "needs_choice" && row.candidates.length > 0
      ? plural(row.candidates.length, "possible match", "possible matches")
      : "",
  ].filter(Boolean);
  const applied = added || row.result === "applied" || row.result === "already_imported";
  const result = skipped ? "skipped" : added ? "applied" : row.result === "skipped" ? undefined : row.result;
  const readThrough = details?.read_through;
  const reading = [
    readThrough !== undefined ? `Read up to ${formatNumber(readThrough)}` : "",
    row.highest_chapter !== undefined && (readThrough !== undefined || row.pending > 0)
      ? `chapters found up to ${formatNumber(row.highest_chapter)}`
      : "",
    details?.last_read_at ? `last read ${formatDate(details.last_read_at)}` : "",
  ].filter(Boolean);
  // The row's own result, not `applied`: a series added by a choice just saved has no count
  // until the row is read again.
  const counted = row.result === "applied" || row.result === "already_imported";
  const placed = counted
    ? [
        `${plural(row.placed, "chapter")} placed`,
        row.pending > 0 ? `${formatNumber(row.pending)} waiting for their chapters` : "",
        row.unplaced > 0 ? `${formatNumber(row.unplaced)} couldn't be placed` : "",
      ].filter(Boolean)
    : [];
  const tooHigh =
    readThrough !== undefined &&
    row.highest_chapter !== undefined &&
    readThrough > row.highest_chapter &&
    !row.message?.includes(SERVER_WARNING);
  return (
    <div ref={body} tabIndex={-1} className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-medium [overflow-wrap:anywhere]">
            {row.title}
            {result ? (
              <Badge variant={result === "skipped" ? "outline" : "secondary"} className="ml-2 align-middle">
                {RESULT_LABELS[result]}
              </Badge>
            ) : null}
            {row.added ? (
              <Badge variant="outline" className="ml-2 align-middle">
                Added to library
              </Badge>
            ) : null}
          </p>
          {summary.length > 0 ? <p className={muted}>{summary.join(" · ")}</p> : null}
          {details?.alt_titles?.length ? <p className={muted}>Also: {some(details.alt_titles)}</p> : null}
          {details?.external_ids?.length ? (
            <p className={muted}>IDs: {some(details.external_ids.map((x) => `${x.provider} ${x.id}`))}</p>
          ) : null}
          {reading.length > 0 ? <p className={muted}>{capital(reading.join(" · "))}</p> : null}
          {placed.length > 0 ? <p className={muted}>{placed.join(" · ")}</p> : null}
          {tooHigh ? (
            <p className="mt-1 flex items-start gap-1.5 text-xs">
              <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
              <span>
                Read up to {formatNumber(readThrough)}, but the highest chapter found is{" "}
                {formatNumber(row.highest_chapter as number)}: check the number.
              </span>
            </p>
          ) : null}
          {row.message ? <p className="mt-1 text-xs [overflow-wrap:anywhere]">{row.message}</p> : null}
        </div>
        {choosable && !matched && !added ? (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={onItsWay}
            aria-label={`Choose the work for ${row.title}`}
            onClick={() => setChoosing(true)}
          >
            Choose
          </Button>
        ) : null}
      </div>
      {entryId ? (
        <Match row={row} entryId={entryId} lead={skipped ? "Was going to" : applied ? "Went to" : "Goes to"} />
      ) : matched && !skipped && !row.entry_id && row.work_id ? (
        // A series added without metadata: there's no catalogue entry to show.
        <p className="text-xs">
          {applied ? "Went to" : "Goes to"}{" "}
          <Link
            to="/works/$workId"
            params={{ workId: row.work_id }}
            className="font-medium underline underline-offset-4"
          >
            your series without metadata
          </Link>
        </p>
      ) : skipped && !row.entry_id && row.work_id ? (
        <p className="text-xs">
          Was going to{" "}
          <Link
            to="/works/$workId"
            params={{ workId: row.work_id }}
            className="font-medium underline underline-offset-4"
          >
            your series without metadata
          </Link>
          . This import can't put it back there: delete the import and upload the file again.
        </p>
      ) : null}
      {changeable ? (
        <div className="flex flex-wrap gap-2">
          {!unfinished ? (
            <Button
              variant="outline"
              size="sm"
              disabled={onItsWay}
              aria-label={`Change the work for ${row.title}`}
              onClick={() => setChoosing(true)}
            >
              Change
            </Button>
          ) : null}
          {!skipped ? (
            <Button
              variant="outline"
              size="sm"
              disabled={onItsWay}
              aria-label={`Don't import ${row.title}`}
              onClick={() => {
                confirmed.current = false;
                if (noEntry) setLeaving(true);
                else skip();
              }}
            >
              Don't import
            </Button>
          ) : entryId && !unfinished ? (
            <Button
              variant="outline"
              size="sm"
              disabled={onItsWay}
              aria-label={`Import ${row.title} after all`}
              onClick={() => store.answer(row, { entryId }, true)}
            >
              {appliesAtOnce(item) ? "Add it to your library now" : "Import it after all"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {answerable ? (
        <Answers
          row={row}
          skipOnly={unfinished}
          pick={pick}
          doubt={store.inDoubt(row.idx)}
          locked={locked}
          onAnswer={onAnswer}
        />
      ) : null}
      {pick ? (
        <SaveState
          pick={pick}
          doubt={store.inDoubt(row.idx)}
          onRetry={() => store.answer(row, pick.want, !appliesAtOnce(item) || pick.confirmed === true)}
        />
      ) : null}
      {noEntry ? (
        <AlertDialog open={leaving} onOpenChange={setLeaving}>
          <AlertDialogContent
            onCloseAutoFocus={(event) => {
              if (!confirmed.current) return;
              event.preventDefault();
              body.current?.focus();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="[overflow-wrap:anywhere]">Don't import {row.title}?</AlertDialogTitle>
              <AlertDialogDescription>
                It goes to your series without metadata, and this can't be taken back in this import: you could still
                choose a catalogue entry for it, but not that series. To get it back, delete the import and upload the
                file again.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep it</AlertDialogCancel>
              <AlertDialogAction onClick={skip}>Don't import</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
      {choosing ? (
        <ChooseDialog
          item={item}
          row={row}
          store={store}
          onChanged={() => store.discard([row.idx])}
          open={choosing}
          onOpenChange={setChoosing}
        />
      ) : null}
    </div>
  );
}

const option =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border px-3 py-1.5 has-checked:border-primary";

/** Whether the server has the answer picked on a row. */
function SaveState({ pick, doubt, onRetry }: { pick: Pick; doubt: boolean; onRetry: () => void }) {
  if (pick.status === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="min-w-0 text-xs text-destructive [overflow-wrap:anywhere]">
          {doubt ? "" : "Not saved: "}
          {pick.error}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {pick.status === "saving"
        ? "Saving…"
        : pick.status === "waiting"
          ? "The source is busy: this will be sent again."
          : pick.status === "saved"
            ? (pick.error ?? "Saved")
            : "Not saved yet"}
    </p>
  );
}

/** The candidates to pick from on the row, or skipping it. Native controls, so keys work as usual. */
function Answers({
  row,
  skipOnly,
  pick,
  doubt,
  locked,
  onAnswer,
}: {
  row: ImportItem;
  skipOnly: boolean;
  pick: Pick | undefined;
  /** The server may have an answer for it. */
  doubt: boolean;
  /** Why the answer can't change: it is in a call that adds it, or it was added. */
  locked: "sending" | "added" | undefined;
  onAnswer: (answer: Choice | undefined) => void;
}) {
  const name = useId();
  const answer = pick?.want;
  const skipped = answer !== undefined && answer.entryId === undefined;
  // An answer the server has can be changed, not taken back.
  const sent =
    doubt || (pick !== undefined && (pick.had !== undefined || pick.status === "saving" || pick.status === "waiting"));
  const why = locked ? (
    <p className="text-xs text-muted-foreground">
      {locked === "added"
        ? "It's in your library now, so the answer can't be changed here."
        : "Being sent: it can be changed once that's done."}
    </p>
  ) : null;
  if (skipOnly || row.candidates.length === 0) {
    return (
      <>
        <label className={`${option} justify-self-start`}>
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={skipped}
            disabled={!!locked || (skipped && sent)}
            onChange={(event) => onAnswer(event.target.checked ? {} : undefined)}
            aria-label={`Skip ${row.title}`}
          />
          Skip
        </label>
        {why}
      </>
    );
  }
  return (
    <fieldset className="grid gap-1.5" disabled={!!locked}>
      <legend className="sr-only">Your answer for {row.title}</legend>
      {row.candidates.map((c) => (
        <label key={c.entry_id} className={option}>
          <input
            type="radio"
            name={name}
            className="size-4 shrink-0 accent-primary"
            checked={answer?.entryId === c.entry_id}
            onChange={() => onAnswer({ entryId: c.entry_id })}
          />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {c.title}
            <span className="block text-xs text-muted-foreground">
              {[
                c.authors?.join(", "),
                c.year,
                c.type ? label(TYPE_LABELS, c.type) : "",
                c.authors_match ? "same author" : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          {c.in_library ? <Badge variant="outline">In library</Badge> : null}
        </label>
      ))}
      <div className="flex flex-wrap gap-1.5">
        <label className={option}>
          <input
            type="radio"
            name={name}
            className="size-4 accent-primary"
            checked={skipped}
            onChange={() => onAnswer({})}
          />
          Skip
        </label>
        {sent ? null : (
          <label className={option}>
            <input
              type="radio"
              name={name}
              className="size-4 accent-primary"
              checked={answer === undefined}
              onChange={() => onAnswer(undefined)}
            />
            Decide later
          </label>
        )}
      </div>
      {why}
    </fieldset>
  );
}

/** The first three, and how many more there are. */
function some(values: string[]): string {
  const more = values.length - 3;
  return `${values.slice(0, 3).join(", ")}${more > 0 ? ` and ${formatNumber(more)} more` : ""}`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
