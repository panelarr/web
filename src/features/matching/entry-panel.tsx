// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { Hourglass, Link2 } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { isApiError } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { useMe } from "@/auth/session";
import { ErrorAlert } from "@/components/states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Cover } from "@/features/catalog/cover";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import { deliberatePress } from "@/lib/deliberate-press";
import { formatDate } from "@/lib/format";
import { Confirm } from "./confirm";
import { refreshMatching, refusal } from "./entry";
import { useTakeBack } from "./use-take-back";

// Loaded when asked for: the download of all scripts has a budget.
export const MatchDialog = lazy(() => import("./match-dialog").then((m) => ({ default: m.MatchDialog })));

type Work = components["schemas"]["Work"];

/**
 * Where a series stands with the catalogue, on its page: the Match button, a possible match,
 * one that waits for an admin, or the match it got later and how to take that back.
 */
export function EntryPanel({ work }: { work: Work }) {
  const { user } = useMe();
  const admin = user.role === "admin";
  const canFix = admin || user.grants.may_manage_matches;
  // What the dialog was opened on; it stays open while the page changes under it.
  const [matching, setMatching] = useState<{ entryId?: string }>();
  return (
    <>
      {work.unmatched && canFix ? <Unmatched work={work} admin={admin} onMatch={setMatching} /> : null}
      {work.entry_match ? <Matched work={work} match={work.entry_match} admin={admin} /> : null}
      {matching ? (
        <Suspense fallback={null}>
          <MatchDialog work={work} entryId={matching.entryId} onClose={() => setMatching(undefined)} />
        </Suspense>
      ) : null}
    </>
  );
}

function Unmatched({
  work,
  admin,
  onMatch,
}: {
  work: Work;
  admin: boolean;
  onMatch: (open: { entryId?: string }) => void;
}) {
  const queryClient = useQueryClient();
  const state = $api.useQuery("get", "/works/{work_id}/entry", { params: { path: { work_id: work.id } } });
  const takeBack = useTakeBack(work.id);
  const [withdrawing, setWithdrawing] = useState<{ id: string; title: string }>();
  const reject = $api.useMutation("put", "/works/{work_id}/entry/rejected/{entry_id}", {
    onSuccess: () => toast.success("Noted: it isn't suggested for this series again."),
    onError: (error) => toast.error(refusal(error)),
    onSettled: () => void refreshMatching(queryClient),
  });
  const waiting = state.data?.waiting;
  const suggestion = waiting ? undefined : state.data?.suggestions[0];
  const more = (state.data?.suggestions.length ?? 0) - 1;
  return (
    <div className="mb-4 grid grid-cols-1 gap-3 sm:mb-6">
      {/* The page was matched meanwhile: it is read again and this goes. */}
      {state.error && !isApiError(state.error, "has_entry") ? (
        <ErrorAlert error={state.error} title="Matching couldn't be read" onRetry={() => void state.refetch()} />
      ) : null}
      {waiting ? (
        <Alert>
          <Hourglass aria-hidden />
          <AlertTitle className="line-clamp-none">
            {waiting.state === "joining" ? "Being joined" : "Waiting for an admin"}
          </AlertTitle>
          <AlertDescription className="[overflow-wrap:anywhere]">
            <p>
              {waiting.state === "joining"
                ? "This series is about to be joined into the one that has the entry."
                : `A match to “${waiting.entry?.title ?? "an entry"}” was asked for. Nothing changes until an admin decides.`}
            </p>
            {waiting.state === "waiting" && waiting.entry ? (
              <div className="mt-1 flex flex-wrap gap-2">
                {admin ? (
                  <Button size="sm" onClick={() => onMatch({ entryId: waiting.entry?.id ?? "" })}>
                    Review
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={takeBack.isPending}
                  onClickCapture={deliberatePress}
                  onClick={() => waiting.entry && setWithdrawing(waiting.entry)}
                >
                  {admin ? "Decline" : "Withdraw"}
                </Button>
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {suggestion ? (
        <section
          aria-label="Possible match"
          className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3"
        >
          <Cover url={suggestion.entry.cover?.url} title={suggestion.entry.title} className="w-12 shrink-0 rounded" />
          <div className="min-w-0 flex-1 basis-40 text-sm [overflow-wrap:anywhere]">
            <h2 className="text-xs font-medium text-muted-foreground">Possible match</h2>
            <p className="font-medium">{suggestion.entry.title}</p>
            <p className="text-xs text-muted-foreground">
              {[
                suggestion.entry.year,
                label(TYPE_LABELS, suggestion.entry.type),
                suggestion.authors_match ? "same author" : undefined,
                more > 0 ? `${more} more under Match` : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => onMatch({ entryId: suggestion.entry.id })}>
              Review match
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={reject.isPending}
              onClickCapture={deliberatePress}
              onClick={() => reject.mutate({ params: { path: { work_id: work.id, entry_id: suggestion.entry.id } } })}
            >
              Not this one
            </Button>
          </div>
        </section>
      ) : null}
      <Button variant="outline" size="sm" className="justify-self-start" onClick={() => onMatch({})}>
        <Link2 aria-hidden />
        Match
      </Button>
      {withdrawing ? (
        <Confirm
          title={admin ? "Decline this match?" : "Withdraw this match?"}
          description={`“${work.title}” stays without metadata. “${withdrawing.title}” then counts as not this series and isn't suggested again; it can still be picked by hand.`}
          confirm={admin ? "Decline" : "Withdraw"}
          onClose={() => setWithdrawing(undefined)}
          onConfirm={() => takeBack.mutate({ waitingFor: withdrawing.id, done: admin ? "Declined." : "Withdrawn." })}
        />
      ) : null}
    </div>
  );
}

function Matched({ work, match, admin }: { work: Work; match: NonNullable<Work["entry_match"]>; admin: boolean }) {
  const takeBack = useTakeBack(work.id);
  const [asking, setAsking] = useState<{ force: boolean }>();
  const force = admin && match.kept_because === "added_since";
  const why =
    match.kept_because === "joined_since"
      ? "It can't be taken back: another series was joined into this one since."
      : match.kept_because === "added_since"
        ? admin
          ? "Others have added the series since."
          : "Somebody else added the series since, so only an admin can take it back."
        : undefined;
  return (
    <section aria-label="Match" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm sm:mb-6">
      <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
        {match.automatic
          ? `Panelarr matched this series to the catalogue by itself on ${formatDate(match.matched_at)}.`
          : `Matched to the catalogue on ${formatDate(match.matched_at)}.`}{" "}
        {why}
      </p>
      {match.can_take_back || force ? (
        <Button
          size="sm"
          variant="outline"
          disabled={takeBack.isPending}
          onClickCapture={deliberatePress}
          onClick={() => setAsking({ force: !match.can_take_back })}
        >
          Take back the match
        </Button>
      ) : null}
      {asking ? (
        <Confirm
          title="Take the match back?"
          description={[
            `“${work.title}” is again as its source described it: title, cover and rating. Reading stays, and so does every series attached by hand. Series found through the entry are only offered again. The entry counts as not this series.`,
            asking.force
              ? "Others added it since. They keep it in their library, so it changes for them too, and somebody who can only use a source found through the entry no longer sees it."
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
          confirm="Take it back"
          onClose={() => setAsking(undefined)}
          onConfirm={() => takeBack.mutate({ force: asking.force, done: "The match was taken back." })}
        />
      ) : null}
    </section>
  );
}
