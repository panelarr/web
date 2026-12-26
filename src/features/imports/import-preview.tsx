// SPDX-License-Identifier: GPL-3.0-or-later

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  Clock,
  FolderTree,
  Hourglass,
  Loader2,
  PackagePlus,
  Play,
  RefreshCw,
  Square,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { ApiError, errorMessage } from "@/api/errors";
import { useIsAdmin } from "@/auth/session";
import { ScrollStrip } from "@/components/scroll-strip";
import { ErrorAlert, Loading, PageHeader } from "@/components/states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatDateTime, formatNumber } from "@/lib/format";
import {
  applyAction,
  countItems,
  type Import,
  importQuery,
  importsQuery,
  invalidateImports,
  isList,
  isRunning,
  isUnfinishedList,
  OUTCOMES,
  originLabel,
  plural,
  RESULT_LABELS,
  stateLabel,
  unmatched,
} from "./imports";
import { OUTCOME_TABS, type OutcomeTab } from "./imports-search";
import { ItemList } from "./item-list";

/**
 * One import: what the backup or list holds, how far matching or applying is, what apply did, and each
 * series by outcome. All of it comes from the server, so a reload (or another device) shows
 * the same; progress follows the user's events.
 */
export function ImportPreview({
  importId,
  outcome,
  onOutcome,
}: {
  importId: string;
  outcome: OutcomeTab | undefined;
  onOutcome: (outcome: OutcomeTab) => void;
}) {
  const query = useQuery(importQuery(importId));
  if (query.error) {
    return (
      <>
        <BackLink />
        <ErrorAlert error={query.error} onRetry={() => void query.refetch()} />
      </>
    );
  }
  if (!query.data) return <Loading />;
  const item = query.data;
  const counts = new Map(item.outcomes.map((o) => [o.outcome, o.series]));
  const list = isList(item);
  const draft = item.state === "draft";
  // A list names no sources, so nothing of it can miss one.
  const tabs = OUTCOME_TABS.filter((id) => !list || id !== "source_missing");
  const tab = outcome && tabs.includes(outcome) ? outcome : (tabs.find((id) => (counts.get(id) ?? 0) > 0) ?? "ready");
  return (
    <>
      <BackLink />
      <PageHeader
        title={item.name || `Import of ${formatDateTime(item.created_at)}`}
        description={
          <>
            {list || item.origin ? originLabel(item) : "A Suwayomi or Mihon backup"}
            {item.name ? ` · ${formatDateTime(item.created_at)}` : ""} ·{" "}
            <span data-testid="import-state">{stateLabel(item)}</span>
          </>
        }
        actions={<DeleteImport item={item} />}
      />
      <div className="grid grid-cols-1 gap-4">
        {item.state === "failed" ? (
          <Alert variant="destructive">
            <AlertTitle>The import failed</AlertTitle>
            <AlertDescription className="[overflow-wrap:anywhere]">
              {item.message || "The server didn't say why."}
            </AlertDescription>
          </Alert>
        ) : null}
        {isRunning(item.state) ? <Running item={item} /> : null}
        <PreviewPanel item={item} />
        <ApplyPanel item={item} />
        <Report item={item} />
        <Waiting item={item} />
        {draft ? null : <Totals item={item} />}
        <PackageHints item={item} />
        <CategoriesNote item={item} />
        <UnusedFields item={item} />
        {draft ? (
          <ItemList item={item} outcome={undefined} total={item.summary.series} label="Titles" />
        ) : item.state !== "previewing" ? (
          <Tabs value={tab} onValueChange={(value) => onOutcome(value as OutcomeTab)}>
            <ScrollStrip>
              <TabsList>
                {tabs.map((id) => (
                  <TabsTrigger key={id} value={id}>
                    {OUTCOMES[id].label}
                    <Badge variant="secondary" className="ml-1.5 tabular-nums">
                      {formatNumber(counts.get(id) ?? 0)}
                    </Badge>
                  </TabsTrigger>
                ))}
              </TabsList>
            </ScrollStrip>
            {tabs.map((id) => (
              <TabsContent key={id} value={id} className="mt-4 grid grid-cols-1 gap-3">
                {id === tab ? (
                  <>
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">
                        {(list && OUTCOMES[id].listHint) || OUTCOMES[id].hint}
                      </p>
                      {(id === "needs_choice" || id === "not_found") && (counts.get(id) ?? 0) > 0 ? (
                        <Rematch item={item} outcome={id} />
                      ) : null}
                    </div>
                    <ItemList item={item} outcome={id} total={counts.get(id) ?? 0} label={list ? "Titles" : "Series"} />
                  </>
                ) : null}
              </TabsContent>
            ))}
          </Tabs>
        ) : null}
      </div>
    </>
  );
}

/** A draft, or a list whose matching stopped: match what isn't matched yet. */
function PreviewPanel({ item }: { item: Import }) {
  const queryClient = useQueryClient();
  const preview = $api.useMutation("post", "/me/imports/{id}/preview", {
    onSuccess: (previewing) => {
      queryClient.setQueryData(importQuery(item.id).queryKey, previewing);
      void invalidateImports(queryClient);
    },
    onError: () => void invalidateImports(queryClient),
  });
  const draft = item.state === "draft";
  if (!draft && !isUnfinishedList(item)) return null;
  const titles = draft ? item.summary.series : unmatched(item);
  return (
    <div className="grid gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-60 text-sm">
          <p className="font-medium">
            {draft
              ? `This list is still a draft with ${plural(titles, "title")}.`
              : `Matching stopped with ${plural(titles, "title")} left.`}
          </p>
          <p className="text-muted-foreground">
            {draft
              ? "Preview it once it's complete: that matches its titles, and nothing can be added afterwards. Nothing changes in your library yet."
              : "Preview it again to match the rest. Until then, matched titles can only be skipped."}
          </p>
        </div>
        <Button
          disabled={preview.isPending || titles === 0}
          onClick={() => preview.mutate({ params: { path: { id: item.id } } })}
        >
          {preview.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Play aria-hidden />}
          {draft ? "Preview list" : "Preview again"}
        </Button>
      </div>
      {preview.error ? <StartError error={preview.error} title="The preview didn't start" /> : null}
    </div>
  );
}

/** Matching a list's open titles once more, e.g. after the catalogue changed. */
function Rematch({ item, outcome }: { item: Import; outcome: "needs_choice" | "not_found" }) {
  const queryClient = useQueryClient();
  const rematch = $api.useMutation("post", "/me/imports/{id}/rematch", {
    onSuccess: (previewing) => {
      queryClient.setQueryData(importQuery(item.id).queryKey, previewing);
      void invalidateImports(queryClient);
    },
    onError: (error) => {
      void invalidateImports(queryClient);
      toast.error(`Couldn't match them again: ${errorMessage(error)}`);
    },
  });
  if (!isList(item) || isRunning(item.state) || isUnfinishedList(item)) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={rematch.isPending}
      onClick={() => rematch.mutate({ params: { path: { id: item.id } }, body: { outcomes: [outcome] } })}
    >
      {rematch.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
      Match again
    </Button>
  );
}

/** Applied reading whose chapters aren't known yet. */
function Waiting({ item }: { item: Import }) {
  const waiting = item.waiting;
  if (!waiting) return null;
  const parts = [
    waiting.chapters > 0 ? plural(waiting.chapters, "listed chapter") : "",
    waiting.read_through > 0 ? `${countItems(item, waiting.read_through)} read further than the chapters found` : "",
  ].filter(Boolean);
  return (
    <Alert>
      <Hourglass aria-hidden />
      <AlertTitle>{countItems(item, waiting.series)} with reading that still waits</AlertTitle>
      <AlertDescription>
        <p>
          {parts.length > 0 ? `${parts.join(", ")}. ` : ""}It is marked when the chapters appear, as long as the import
          isn't deleted.
        </p>
        {waiting.works_gone > 0 ? (
          <p>
            {countItems(item, waiting.works_gone)} lost their work in Panelarr, so their reading can't be placed: import
            them again.
          </p>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function BackLink() {
  return (
    <Link
      to="/settings"
      search={{ tab: "import" }}
      className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" aria-hidden />
      Imports
    </Link>
  );
}

/** Matching or applying, followed live; either can be cancelled. */
function Running({ item }: { item: Import }) {
  const queryClient = useQueryClient();
  const { done, total } = item.progress;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const what = `${item.state === "applying" ? "Importing" : "Matching"} ${isList(item) ? "titles" : "series"}`;
  const cancel = $api.useMutation("post", "/me/imports/{id}/cancel", {
    onSuccess: (cancelled) => {
      queryClient.setQueryData(importQuery(item.id).queryKey, cancelled);
      void queryClient.invalidateQueries({ queryKey: importsQuery().queryKey });
      toast.success(item.state === "applying" ? "Import cancelled: what it applied stays." : "Matching cancelled.");
    },
    onError: (error) => {
      // It finished (or stopped) meanwhile: show where it is now.
      void queryClient.invalidateQueries({ queryKey: importQuery(item.id).queryKey });
      toast.error(
        error instanceof ApiError && error.code === "import_not_running"
          ? "The import had stopped already."
          : `Couldn't cancel the import: ${errorMessage(error)}`,
      );
    },
  });
  return (
    <div className="grid gap-2 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex flex-1 items-center gap-2 text-sm font-medium">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {what}: {formatNumber(done)} of {formatNumber(total)}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={cancel.isPending}
          onClick={() => cancel.mutate({ params: { path: { id: item.id } } })}
        >
          {cancel.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Square aria-hidden />}
          Cancel import
        </Button>
      </div>
      <Progress value={pct} aria-label={what} />
      <p className="text-xs text-muted-foreground">
        {item.state === "applying"
          ? "You can leave this page: the import goes on, and what it applied stays even if you cancel it."
          : "You can leave this page: matching goes on, and the import stays under Settings → Import."}
      </p>
    </div>
  );
}

/** Apply a finished preview, or resume a cancelled or failed apply. */
function ApplyPanel({ item }: { item: Import }) {
  const queryClient = useQueryClient();
  const action = applyAction(item);
  const apply = $api.useMutation("post", "/me/imports/{id}/apply", {
    onSuccess: (applying) => {
      queryClient.setQueryData(importQuery(item.id).queryKey, applying);
      void queryClient.invalidateQueries({ queryKey: importsQuery().queryKey });
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: importsQuery().queryKey }),
  });
  if (!action) return null;
  const list = isList(item);
  const counts = new Map(item.outcomes.map((o) => [o.outcome, o.series]));
  // Applied again after matching again, only what's new goes in.
  // (A skipped one isn't among the matched, so it isn't taken off.)
  const done = item.results.reduce((n, r) => (r.result === "skipped" ? n : n + r.series), 0);
  const matched = (counts.get("ready") ?? 0) + (counts.get("in_library") ?? 0) + (counts.get("source_missing") ?? 0);
  const going = Math.max(0, matched - done);
  const open = (counts.get("needs_choice") ?? 0) + (counts.get("not_found") ?? 0);
  const run = () => apply.mutate({ params: { path: { id: item.id } } });
  return (
    <div className="grid gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-60 text-sm">
          {action === "apply" ? (
            <>
              <p className="font-medium">Apply this import to bring {countItems(item, going)} into your library.</p>
              <p className="text-muted-foreground">
                {list
                  ? "Chapters you read are marked, also those that appear later, and newer reading in Panelarr always wins."
                  : "Read chapters keep their times, bookmarks come along, and newer reading in Panelarr always wins."}
                {open > 0 ? ` Choose or skip the ${countItems(item, open)} that need it, before or after.` : ""}
              </p>
            </>
          ) : (
            <>
              <p className="font-medium">The import stopped before it was done.</p>
              <p className="text-muted-foreground">
                Resume it to go on with the {list ? "titles" : "series"} it hasn't applied yet.
              </p>
            </>
          )}
        </div>
        {action === "apply" ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button disabled={apply.isPending}>
                {apply.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Play aria-hidden />}
                Apply import
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Apply this import?</AlertDialogTitle>
                <AlertDialogDescription>
                  {countItems(item, going)} {going === 1 ? "goes" : "go"} into your library with their read chapters and
                  bookmarks. Nothing you read in Panelarr is undone. Deleting the import later doesn't take them out
                  again: use Remove and Mark unread for that.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Not yet</AlertDialogCancel>
                <AlertDialogAction onClick={run}>Apply</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <Button disabled={apply.isPending} onClick={run}>
            {apply.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Play aria-hidden />}
            Resume import
          </Button>
        )}
      </div>
      {apply.error ? <StartError error={apply.error} title="The import didn't start" /> : null}
    </div>
  );
}

function StartError({ error, title }: { error: unknown; title: string }) {
  const imports = useQuery(importsQuery());
  const running = imports.data?.imports.find((i) => isRunning(i.state));
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "import_running") {
    return (
      <Alert>
        <AlertTitle>Another import is running</AlertTitle>
        <AlertDescription>
          <p>One import at a time: wait for it to finish or cancel it, then start this one.</p>
          {running ? (
            <Link
              to="/settings/imports/$importId"
              params={{ importId: running.id }}
              className="mt-1 font-medium text-foreground underline underline-offset-4"
            >
              Open the running import
            </Link>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (code === "import_state") {
    return (
      <Alert variant="destructive">
        <AlertTitle>This import can't be applied</AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">{errorMessage(error)}</AlertDescription>
      </Alert>
    );
  }
  return <ErrorAlert error={error} title={title} />;
}

/** What apply did: series imported, already imported and skipped, and times it capped. */
function Report({ item }: { item: Import }) {
  if (item.results.length === 0) return null;
  const counts = new Map(item.results.map((r) => [r.result, r.series]));
  const clamped = item.summary.clamped_times ?? 0;
  const dropped = item.summary.dropped_dates ?? 0;
  return (
    <section aria-label="Report" className="grid gap-2">
      <dl className="grid grid-cols-3 gap-2">
        {(["applied", "already_imported", "skipped"] as const).map((result) => (
          <div key={result} className="rounded-xl border bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{RESULT_LABELS[result]}</dt>
            <dd className="text-2xl font-semibold tabular-nums">{formatNumber(counts.get(result) ?? 0)}</dd>
          </div>
        ))}
      </dl>
      {clamped > 0 ? (
        <Alert>
          <Clock aria-hidden />
          <AlertTitle>{plural(clamped, "last-read time")} in the future</AlertTitle>
          <AlertDescription>
            {isList(item) ? "A clock was probably off." : "The other app's clock was probably off."} They were set to
            when the import ran, so History shows them then.
          </AlertDescription>
        </Alert>
      ) : null}
      {dropped > 0 ? (
        <Alert>
          <Clock aria-hidden />
          <AlertTitle>{plural(dropped, "chapter date")} left out</AlertTitle>
          <AlertDescription>
            They would have moved "Continue" back. Those chapters are marked read without a date.
          </AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}

function Totals({ item }: { item: Import }) {
  const s = item.summary;
  const first: Array<[string, number]> = isList(item)
    ? [
        ["Titles", s.series],
        ["With “read up to”", s.read_through ?? 0],
      ]
    : [["Series", s.series]];
  const tiles: Array<[string, number]> = [
    ...first,
    ["Chapters read", s.chapters_read],
    ["Bookmarks", s.bookmarks],
    ["In progress", s.in_progress],
  ];
  const left = [
    s.out_of_library > 0 ? `${plural(s.out_of_library, "series", "series")} outside the library` : "",
    s.tracker_links > 0 ? plural(s.tracker_links, "tracker link") : "",
  ].filter(Boolean);
  return (
    <section aria-label="Totals" className="grid gap-2">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
        {tiles.map(([label, value]) => (
          <div key={label} className="rounded-xl border bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-2xl font-semibold tabular-nums">{formatNumber(value)}</dd>
          </div>
        ))}
      </dl>
      {left.length > 0 ? (
        <p className="text-xs text-muted-foreground">Also in the backup, not imported: {left.join(", ")}.</p>
      ) : null}
    </section>
  );
}

function PackageHints({ item }: { item: Import }) {
  const isAdmin = useIsAdmin();
  const hints = item.summary.package_hints;
  if (hints.length === 0) return null;
  const series = hints.reduce((n, h) => n + h.series, 0);
  return (
    <Alert>
      <PackagePlus aria-hidden />
      <AlertTitle>
        {plural(series, "series", "series")} could get their source from {hints.length === 1 ? "a package" : "packages"}
      </AlertTitle>
      <AlertDescription>
        <ul className="grid gap-1">
          {hints.map((hint) => (
            <li key={`${hint.plugin_id}/${hint.package_id}`} className="[overflow-wrap:anywhere]">
              Installing {hint.package_name} would attach {plural(hint.series, "series", "series")}.
              {isAdmin ? (
                <>
                  {" "}
                  <Link
                    to="/admin/plugins/$pluginId"
                    params={{ pluginId: hint.plugin_id }}
                    search={{ tab: "extensions", pkg: hint.package_id }}
                    className="font-medium text-foreground underline underline-offset-4"
                  >
                    Open {hint.package_name} in Extensions
                  </Link>
                </>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="mt-1">
          {isAdmin
            ? "Once it's installed, import the backup again to attach them."
            : "Ask an admin to install it; then import the backup again to attach them."}
        </p>
      </AlertDescription>
    </Alert>
  );
}

/** Fields of a list that are kept but do nothing yet (categories have their own note). */
function UnusedFields({ item }: { item: Import }) {
  const unused = (item.summary.not_used_yet ?? []).filter(
    (u) => u.field !== "categories" || item.summary.categories.length === 0,
  );
  if (unused.length === 0) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Kept with the import, not used yet: {unused.map((u) => `${u.field} (${countItems(item, u.series)})`).join(", ")}.
    </p>
  );
}

function CategoriesNote({ item }: { item: Import }) {
  const categories = item.summary.categories;
  if (categories.length === 0) return null;
  return (
    <Alert>
      <FolderTree aria-hidden />
      <AlertTitle>Categories aren't imported yet: {plural(categories.length, "category", "categories")}</AlertTitle>
      <AlertDescription className="[overflow-wrap:anywhere]">
        {categories.map((c) => `${c.name} (${formatNumber(c.series)})`).join(", ")}
      </AlertDescription>
    </Alert>
  );
}

function DeleteImport({ item }: { item: Import }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const remove = $api.useMutation("delete", "/me/imports/{id}", {
    onSuccess: async (deleted) => {
      queryClient.removeQueries({ queryKey: importQuery(item.id).queryKey });
      void queryClient.invalidateQueries({ queryKey: importsQuery().queryKey });
      // 200 says what was still waiting and is given up now; 204 that nothing was.
      const given = deleted?.waiting.series;
      toast.success(
        given ? `Import deleted. Waiting reading of ${countItems(item, given)} was given up.` : "Import deleted",
      );
      await navigate({ to: "/settings", search: { tab: "import" } });
    },
    onError: (error) => toast.error(`Couldn't delete the import: ${errorMessage(error)}`),
  });
  const applied = item.state === "applying" || item.results.some((r) => r.result !== "skipped");
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" disabled={remove.isPending}>
          {remove.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Trash2 aria-hidden />}
          Delete
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this import?</AlertDialogTitle>
          <AlertDialogDescription>
            {isRunning(item.state) ? "It stops, and its " : "Its "}
            preview and {isList(item) ? "list of titles" : "series list"} go.{" "}
            {applied ? "What it already brought into your library stays there." : "Nothing in your library changes."}
            {item.waiting
              ? ` ${countItems(item, item.waiting.series)} still ${item.waiting.series === 1 ? "has" : "have"} reading waiting for chapters, which is given up.`
              : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => remove.mutate({ params: { path: { id: item.id } } })}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
