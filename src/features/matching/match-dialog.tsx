// SPDX-License-Identifier: GPL-3.0-or-later

import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ArrowLeft, Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { isApiError } from "@/api/errors";
import { MANUAL } from "@/api/events";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { escapeClearsSearchFirst, SearchInput } from "@/components/search-input";
import { ErrorAlert, Loading } from "@/components/states";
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
import { useCatalogSearch } from "@/features/catalog/catalog-search";
import { Cover } from "@/features/catalog/cover";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import { reasonText } from "@/features/joins/reasons";
import { deliberatePress } from "@/lib/deliberate-press";
import { readEntryState, readWork, refreshMatching, refusal, unanswered } from "./entry";

type Entry = components["schemas"]["CatalogEntrySummary"];
type Preview = components["schemas"]["WorkEntryPreview"];
type Result = components["schemas"]["WorkEntryResult"];

export interface MatchDialogProps {
  work: { id: string; title: string; cover_url?: string | undefined };
  /** Opens on what matching to this entry would do, instead of on the entries to pick from. */
  entryId?: string | undefined;
  onClose: () => void;
}

/**
 * Matches a series without metadata to a catalogue entry: pick one, read what would happen,
 * then confirm. Whether two series get joined, which can't be undone, is said before.
 */
export function MatchDialog({ work, entryId: initial, onClose }: MatchDialogProps) {
  const [entryId, setEntryId] = useState(initial);
  // There is no trigger to give focus back to: it remembers what had it.
  const [opener] = useState(() => document.activeElement);
  // Kept while a preview is looked at, so Back returns to the same results.
  const [text, setText] = useState(work.title);
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(entryId);
  // The view changed under the focus: it goes to the heading, which says what is shown now.
  useEffect(() => {
    if (shown.current !== entryId) heading.current?.focus();
    shown.current = entryId;
  }, [entryId]);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-xl"
        onEscapeKeyDown={escapeClearsSearchFirst}
        onOpenAutoFocus={(event) => {
          // Opened on a match to review, it starts on the heading, not on the first button.
          if (initial !== undefined) {
            event.preventDefault();
            heading.current?.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const back = opener instanceof HTMLElement && opener.isConnected ? opener : undefined;
          (back ?? document.getElementById("series-title"))?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle ref={heading} tabIndex={-1} className="[overflow-wrap:anywhere] outline-none">
            {entryId ? "What this match does" : "Match to the catalogue"}
          </DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {entryId
              ? "Nothing changes until you confirm."
              : `Pick the catalogue entry “${work.title}” belongs to. The next step says what will happen.`}
          </DialogDescription>
        </DialogHeader>
        {entryId ? (
          <Confirmation
            key={entryId}
            work={work}
            entryId={entryId}
            onBack={() => setEntryId(undefined)}
            onClose={onClose}
          />
        ) : (
          <Pick work={work} text={text} onText={setText} onPick={setEntryId} />
        )}
      </DialogContent>
    </Dialog>
  );
}

const facts = (entry: Entry, more: Array<string | undefined> = []) =>
  [entry.year, label(TYPE_LABELS, entry.type), ...more].filter(Boolean).join(" · ");

function EntryRow({ entry, more, onPick }: { entry: Entry; more?: Array<string | undefined>; onPick: () => void }) {
  return (
    <li className="flex items-center gap-3 rounded-lg border p-2.5">
      <Cover url={entry.cover?.url} title={entry.title} className="w-10 shrink-0 rounded" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{entry.title}</p>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{facts(entry, more)}</p>
      </div>
      <Button size="sm" className="shrink-0" onClick={onPick} aria-label={`Choose ${entry.title}`}>
        Choose
      </Button>
    </li>
  );
}

function Pick({
  work,
  text,
  onText,
  onPick,
}: {
  work: MatchDialogProps["work"];
  text: string;
  onText: (text: string) => void;
  onPick: (entryId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [q] = useDebouncedValue(text.trim(), { wait: 300 });
  const state = $api.useQuery("get", "/works/{work_id}/entry", { params: { path: { work_id: work.id } } });
  const results = useCatalogSearch({ q, page_size: 20 }, { enabled: q !== "" });
  const hits = results.data?.pages.flatMap((page) => page.hits) ?? [];
  const allow = $api.useMutation("delete", "/works/{work_id}/entry/rejected/{entry_id}", {
    onError: (error) => toast.error(refusal(error)),
    onSettled: () => void refreshMatching(queryClient),
  });
  const suggestions = state.data?.suggestions ?? [];
  const rejected = state.data?.rejected ?? [];
  return (
    <>
      {suggestions.length > 0 ? (
        <section aria-label="Suggested" className="grid gap-2">
          <h3 className="text-sm font-medium">Suggested</h3>
          <ul className="grid grid-cols-1 gap-2">
            {suggestions.map((c) => (
              <EntryRow
                key={c.entry.id}
                entry={c.entry}
                more={[c.authors_match ? "same author" : undefined]}
                onPick={() => onPick(c.entry.id)}
              />
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-label="Search the catalogue" className="grid grid-cols-1 gap-2">
        <h3 className="text-sm font-medium">Search the catalogue</h3>
        <search>
          <SearchInput
            icon
            enterKeyHint="search"
            aria-label="Search the catalogue"
            placeholder="Search by any title"
            value={text}
            onChange={onText}
          />
        </search>
        {results.error ? <ErrorAlert error={results.error} onRetry={() => void results.refetch()} /> : null}
        {q !== "" && results.isPending ? <Loading /> : null}
        {results.data && hits.length === 0 ? (
          <p className="text-sm text-muted-foreground" role="status">
            Nothing found for “{q}”. Try another title.
          </p>
        ) : null}
        {hits.length > 0 ? (
          <ul className="grid grid-cols-1 gap-2" aria-label="Catalogue results">
            {hits.map(({ entry, matched }) => (
              <EntryRow
                key={entry.id}
                entry={entry}
                more={[matched ? `“${matched}”` : undefined, entry.library_work_id ? "in your library" : undefined]}
                onPick={() => onPick(entry.id)}
              />
            ))}
          </ul>
        ) : null}
        {results.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            className="justify-self-center"
            disabled={results.isFetchingNextPage}
            onClick={() => void results.fetchNextPage()}
          >
            {results.isFetchingNextPage ? <Loader2 className="animate-spin" aria-hidden /> : null}
            More results
          </Button>
        ) : null}
      </section>
      {rejected.length > 0 ? (
        <section aria-label="Marked as not this series" className="grid gap-2">
          <h3 className="text-sm font-medium">Marked as not this series</h3>
          <ul className="grid grid-cols-1 gap-2">
            {rejected.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{entry.title}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={allow.isPending}
                  aria-label={`Suggest ${entry.title} again`}
                  onClick={() => allow.mutate({ params: { path: { work_id: work.id, entry_id: entry.id } } })}
                >
                  Suggest again
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Choose ${entry.title}`} onClick={() => onPick(entry.id)}>
                  Choose
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function Confirmation({
  work,
  entryId,
  onBack,
  onClose,
}: {
  work: MatchDialogProps["work"];
  entryId: string;
  onBack: () => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const admin = useMe().user.role === "admin";
  const checkId = useId();
  const preview = $api.useQuery(
    "get",
    "/works/{work_id}/entry/preview",
    { params: { path: { work_id: work.id }, query: { entry_id: entryId } } },
    { meta: MANUAL, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false },
  );
  const [notice, setNotice] = useState<string>();
  // The checkbox holds for the preview it was ticked under, not for a newer one.
  const [sureOf, setSureOf] = useState<string>();
  const [reading, setReading] = useState(false);
  // A refusal or a newer preview: back to the top, where it says what happened and what confirming does.
  const top = useRef<HTMLDivElement>(null);
  const read = preview.data?.revision;
  useEffect(() => {
    const dialog = top.current?.closest('[role="dialog"]');
    if (dialog && (notice || read)) dialog.scrollTop = 0;
  }, [notice, read]);
  // Closed while an answer was out: it is still said, and nothing else is moved.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  // What was confirmed, as it was then: by the time the answer is in, the series may already
  // carry the entry's title.
  const asked = useRef({ title: work.title, plan: preview.data });
  const done = (result: Result) => {
    const { title, plan } = asked.current;
    if (result.state === "waiting") toast.success(`Sent to an admin: “${title}” stays as it is until they decide.`);
    else if (result.state === "joining") {
      toast.success(plan?.into_title ? `Joining “${title}” into “${plan.into_title}”.` : "Joining the two series.");
    } else toast.success(plan ? `“${title}” is matched to “${plan.entry.title}”.` : "Matched.");
    if (!gone.current) onClose();
  };
  /** After a call without a clear answer: what the server has, if it says it was done. */
  const standing = async (): Promise<Result | undefined> => {
    const now = await readWork(work.id);
    if (now.id !== work.id) return { state: "joining" };
    if (!now.unmatched) return now.entry_id === entryId ? { state: "matched" } : undefined;
    const { waiting } = await readEntryState(work.id);
    if (waiting?.entry?.id !== entryId) return undefined;
    // An admin who forces it was the one to decide: still waiting means nothing was done.
    const forced = admin && asked.current.plan?.outcome === "held";
    return forced && waiting.state === "waiting" ? undefined : { state: waiting.state };
  };
  const send = $api.useMutation("put", "/works/{work_id}/entry", {
    onSuccess: (result) => {
      void refreshMatching(queryClient);
      done(result);
    },
    onError: async (error) => {
      void refreshMatching(queryClient);
      const lost = unanswered(error);
      if (lost) {
        setReading(true);
        const now = await standing().catch(() => undefined);
        setReading(false);
        if (now) return done(now);
      }
      const said = lost ? "No answer from the server: it may or may not have been done." : refusal(error);
      if (gone.current) return void toast.error(`“${asked.current.title}”: ${said}`);
      const code = isApiError(error) ? error.code : "";
      if (code === "has_entry") {
        toast.info(said);
        return onClose();
      }
      setNotice(said);
      setSureOf(undefined);
      if (["match_changed", "match_held", "kept_apart"].includes(code)) void preview.refetch();
    },
  });
  const reject = $api.useMutation("put", "/works/{work_id}/entry/rejected/{entry_id}", {
    onSuccess: () => {
      toast.success("Noted: it isn't suggested for this series again.");
      if (!gone.current) onClose();
    },
    onError: (error) => toast.error(refusal(error)),
    onSettled: () => void refreshMatching(queryClient),
  });

  const plan = preview.data;
  const busy = send.isPending || reject.isPending || reading || preview.isFetching;
  // A join can't be undone; a held match may be one.
  const joins = plan?.outcome === "join" || (plan?.outcome === "held" && plan.into !== undefined);
  // The buttons aren't kept in view for a join or a held match: with large text they would cover the message.
  const inline = joins || plan?.outcome === "held";
  const force = plan?.outcome === "held" && admin;
  const action = !plan
    ? undefined
    : plan.outcome === "match"
      ? "Match"
      : plan.outcome === "join"
        ? "Join the two"
        : plan.outcome === "held"
          ? admin
            ? joins
              ? "Join anyway"
              : "Match anyway"
            : "Ask an admin"
          : undefined;

  // What became of the last confirmation. A join's warning stays above it.
  const said = notice ? (
    <Alert role="alert">
      <AlertTriangle aria-hidden />
      <AlertDescription className="[overflow-wrap:anywhere]">{notice}</AlertDescription>
    </Alert>
  ) : null;

  return (
    <div ref={top} className="grid grid-cols-1 gap-4">
      {joins ? null : said}
      {preview.error ? (
        <ErrorAlert
          error={preview.error}
          title={
            isApiError(preview.error, "has_entry")
              ? "Somebody matched this series meanwhile"
              : "Couldn't see what this would do"
          }
          onRetry={() => void preview.refetch()}
        />
      ) : null}
      {preview.isPending ? <Loading /> : null}
      {plan ? (
        <>
          {/* First: the buttons stay at the bottom, so what comes last can be out of sight behind them. */}
          <Outcome plan={plan} title={work.title} admin={admin} />
          {joins ? said : null}
          <dl className="grid grid-cols-2 gap-3 text-sm [overflow-wrap:anywhere]">
            <div className="flex min-w-0 flex-col gap-1">
              <dt className="text-xs text-muted-foreground">This series</dt>
              <dd className="flex flex-col gap-1 font-medium">
                <Cover url={work.cover_url} title={work.title} className="w-16 rounded-md" />
                {work.title}
              </dd>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <dt className="text-xs text-muted-foreground">Catalogue entry</dt>
              <dd className="flex flex-col gap-1 font-medium">
                <Cover url={plan.entry.cover?.url} title={plan.entry.title} className="w-16 rounded-md" />
                {plan.entry.title}
                <span className="text-xs font-normal text-muted-foreground">{facts(plan.entry)}</span>
              </dd>
            </div>
          </dl>
        </>
      ) : null}
      {force ? (
        <div className="flex items-start gap-2">
          <Checkbox
            id={checkId}
            checked={sureOf === plan.revision}
            onCheckedChange={(on) => setSureOf(on === true ? plan.revision : undefined)}
            className="mt-0.5"
          />
          <Label htmlFor={checkId} className="leading-snug font-normal">
            I compared the two: it is the same series
          </Label>
        </div>
      ) : null}
      <DialogFooter className={inline ? "static sm:flex-wrap" : "sm:flex-wrap"}>
        <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onBack} disabled={send.isPending}>
          <ArrowLeft aria-hidden />
          Other entries
        </Button>
        {plan && plan.outcome !== "apart" ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClickCapture={deliberatePress}
            onClick={() => reject.mutate({ params: { path: { work_id: work.id, entry_id: entryId } } })}
          >
            Not this one
          </Button>
        ) : null}
        {plan && action ? (
          <Button
            type="button"
            disabled={busy || (force && sureOf !== plan.revision)}
            onClickCapture={deliberatePress}
            onClick={() => {
              setNotice(undefined);
              asked.current = { title: work.title, plan };
              send.mutate({
                params: { path: { work_id: work.id } },
                body: { entry_id: entryId, revision: plan.revision, ...(force ? { force: true } : {}) },
              });
            }}
          >
            {send.isPending || reading ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {action}
          </Button>
        ) : null}
      </DialogFooter>
    </div>
  );
}

/** What confirming does: above all, whether two series become one. */
function Outcome({ plan, title, admin }: { plan: Preview; title: string; admin: boolean }) {
  const other = plan.into_title ? `“${plan.into_title}”` : "another series";
  const joined = `“${title}” becomes part of ${other}, which stays. Libraries, reading, chapters and files of both are kept on that one.`;
  if (plan.outcome === "match") {
    return (
      <div className="grid gap-2 text-sm [overflow-wrap:anywhere]">
        <p>
          “{title}” takes this entry. Its address, chapters, files and everyone's reading stay; its title, cover and
          rating become the entry's.
        </p>
        <p className="font-medium">
          No two series are joined. You can take the match back as long as nobody else adds the series.
        </p>
      </div>
    );
  }
  if (plan.outcome === "join") {
    return (
      <Alert variant="destructive">
        <AlertTriangle aria-hidden />
        <AlertTitle className="line-clamp-none">This joins two series and can't be undone</AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">{joined}</AlertDescription>
      </Alert>
    );
  }
  if (plan.outcome === "apart") {
    return (
      <Alert>
        <AlertTriangle aria-hidden />
        <AlertTitle className="line-clamp-none">These two are kept apart</AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">
          An admin said that “{title}” and {other} aren't the same series. It can't be matched to this entry until that
          is taken back.
          {admin ? (
            <Link
              to="/admin/metadata"
              search={{ tab: "joins", state: "apart" }}
              className="font-medium text-foreground underline underline-offset-4"
            >
              See the pairs kept apart
            </Link>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (plan.outcome !== "held") {
    return <p className="text-sm">This version doesn't know what this match would do. Reload the page.</p>;
  }
  if (!admin) {
    return (
      <Alert>
        <AlertTriangle aria-hidden />
        <AlertTitle className="line-clamp-none">An admin has to decide</AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">
          Nothing changes until they do.{" "}
          {plan.into
            ? `If they agree, two series are joined, which can't be undone: ${joined}`
            : "If they agree, this may join two series, which can't be undone."}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <>
      <Alert variant="destructive">
        <AlertTriangle aria-hidden />
        <AlertTitle className="line-clamp-none">
          {plan.into ? "This joins two series and can't be undone" : "There is a reason against this match"}
        </AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">
          {plan.into ? joined : "No two series are joined."}
        </AlertDescription>
      </Alert>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {(plan.reasons ?? []).map((reason) => (
          <li key={reason}>
            {reason === "hides_work" && !plan.into
              ? "Someone who follows it would no longer see it: the entry's content rating is above what they may see."
              : reasonText(reason)}
          </li>
        ))}
      </ul>
    </>
  );
}
