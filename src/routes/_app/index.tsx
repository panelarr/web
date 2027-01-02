// SPDX-License-Identifier: GPL-3.0-or-later

import { onlineManager } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, Info, LibraryBig, ListFilter, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { errorMessage, isApiError } from "@/api/errors";
import { useLibraryShown } from "@/api/events-context";
import { useMe } from "@/auth/session";
import { HeaderSearch } from "@/components/header-search";
import { EmptyState, ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { VirtualGrid } from "@/components/virtual-grid";
import { VirtualList } from "@/components/virtual-list";
import { useLibrary } from "@/features/catalog/library-index";
import { expressionProblem, isUnsupported, useMatches, useQuietly } from "@/features/library/expressions";
import { useHeldOrder } from "@/features/library/held-order";
import { LibraryCard, LibraryRow } from "@/features/library/library-card";
import { LibrarySheet } from "@/features/library/library-sheet";
import {
  activeFilters,
  DEFAULT_VIEW,
  fromDefinition,
  type LibraryView,
  SORTS,
  type Sort,
  toDefinition,
  viewLibrary,
  withoutFilters,
} from "@/features/library/library-view";
import { ManageViewsSheet } from "@/features/library/manage-views-sheet";
import { NewViewDialog } from "@/features/library/new-view-dialog";
import { useLibraryViews } from "@/features/library/use-library-views";
import { useScrollPlace } from "@/features/library/use-scroll-place";
import { ViewSwitcher } from "@/features/library/view-switcher";
import { usePreference } from "@/lib/preferences";
import { cn } from "@/lib/utils";

interface LibrarySearch {
  q?: string;
  /** The saved view shown; without it, the default view. */
  view?: string;
  /** Filters from before saved views (`?only=unread,started`): dropped on load. */
  only?: string;
}

export const Route = createFileRoute("/_app/")({
  validateSearch: (search: Record<string, unknown>): LibrarySearch => ({
    ...(typeof search.q === "string" && search.q ? { q: search.q } : {}),
    ...(typeof search.view === "string" && search.view ? { view: search.view } : {}),
    ...(search.only !== undefined ? { only: String(search.only) } : {}),
  }),
  beforeLoad: ({ search }) => {
    // Old links' filters would be a third place a view's state lives: replaced, not kept.
    if (search.only !== undefined) {
      const { only: _, ...rest } = search;
      throw redirect({ to: "/", search: rest, replace: true });
    }
  },
  component: LibraryPage,
});

/** The sort and display remembered before saved views: the first view starts from them. */
function parseRemembered(raw: unknown): LibraryView {
  const saved = (raw ?? {}) as Partial<Record<string, unknown>>;
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  return {
    ...DEFAULT_VIEW,
    sort: typeof saved.sort === "string" && saved.sort in SORTS ? (saved.sort as Sort) : DEFAULT_VIEW.sort,
    reverse: flag(saved.reverse, DEFAULT_VIEW.reverse),
    layout:
      saved.layout === "compact" || saved.layout === "list" || saved.layout === "comfortable"
        ? saved.layout
        : DEFAULT_VIEW.layout,
    unreadBadges: flag(saved.unreadBadges, DEFAULT_VIEW.unreadBadges),
    downloadBadges: flag(saved.downloadBadges, DEFAULT_VIEW.downloadBadges),
    continueButton: flag(saved.continueButton, DEFAULT_VIEW.continueButton),
  };
}

/** How long to wait before asking again for preferences that didn't load (then doubled). */
const PREFERENCES_RETRY_MS = 2_000;

/** The name of the view every user starts with. */
const FIRST_VIEW = "Library";

function LibraryPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const library = useLibrary();
  useLibraryShown();
  const views = useLibraryViews();
  const { user } = useMe();
  // Admins see every rating, whatever their grant says.
  const ceiling = user.role === "admin" ? "pornographic" : user.grants.content_rating_ceiling;
  // Read only: the old preference is left as it was, so an older app still finds it.
  const remembered = usePreference("library", parseRemembered);
  const [sheet, setSheet] = useState(false);
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState(false);
  const [searching, setSearching] = useState(false);
  const [notice, setNotice] = useState(false);
  // "Show everything" in an empty view: the whole library for now, the view left as it is.
  // It holds the view's ID, so it ends when another view is shown (and on a reload).
  const [everything, setEverything] = useState<string>();
  // Conditions typed and not in use, by view: closing the sheet doesn't lose them.
  const [drafts, setDrafts] = useState<Readonly<Record<string, string | undefined>>>({});
  // Whether the sheet's condition part is open, as last set for a view.
  const [advanced, setAdvanced] = useState<{ view: string; open: boolean }>();
  // The sheet was opened for the condition: its part is brought into view.
  const [reveal, setReveal] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);

  const list = views.views;
  const requested = search.view;
  const active = list?.find((v) => (requested ? v.id === requested : v.default));

  // The first visit after saved views arrived: the user's remembered setup becomes their
  // first view. Another device may do the same at the same moment: its name is then taken,
  // and creating it refetches the list that device made.
  const started = useRef(false);
  const needsFirst = views.query.isSuccess && list?.length === 0;
  useEffect(() => {
    // Only from preferences that loaded: made from the defaults, the view would lose the
    // user's sort and display for good, as the first view is only made once.
    if (started.current || !needsFirst || !remembered.loaded) return;
    started.current = true;
    views.create
      .mutateAsync({ name: FIRST_VIEW, definition: toDefinition(remembered.value), default: true })
      .catch((error: unknown) => {
        if (!isApiError(error, "name_taken")) toast.error(`Your library view wasn't saved: ${errorMessage(error)}`);
      });
  }, [needsFirst, remembered.loaded, remembered.value, views.create]);

  // The preferences didn't load: the library shows with the defaults, and they are asked
  // for again, less often each time, until the first view can be made.
  const attempts = useRef(0);
  const { failedAt, retry: retryRemembered } = remembered;
  useEffect(() => {
    if (!needsFirst || failedAt === undefined) return;
    const delay = Math.min(PREFERENCES_RETRY_MS * 2 ** attempts.current, 60_000);
    const timer = setTimeout(() => {
      attempts.current += 1;
      retryRemembered();
    }, delay);
    return () => clearTimeout(timer);
  }, [needsFirst, failedAt, retryRemembered]);

  // A view that isn't (or is no longer) the user's: their default instead. One they had here
  // (deleted just now, or on another device) goes quietly; a link to someone else's says so.
  const seen = useRef(new Set<string>());
  for (const view of list ?? []) seen.current.add(view.id);
  useEffect(() => {
    if (!requested || !list || list.length === 0 || list.some((v) => v.id === requested)) return;
    if (!seen.current.has(requested)) setNotice(true);
    void navigate({ search: ({ view: _, ...rest }) => rest, replace: true });
  }, [requested, list, navigate]);

  const saved = active ? fromDefinition(active.definition) : remembered.value;
  const showingEverything = active !== undefined && everything === active.id;
  useEffect(() => {
    if (everything !== undefined && everything !== active?.id) setEverything(undefined);
  }, [everything, active?.id]);
  const view: LibraryView = { ...(showingEverything ? withoutFilters(saved) : saved), q: search.q };
  const change = (next: Partial<LibraryView>) => {
    const { q, ...rest } = next;
    if (active && Object.keys(rest).length > 0) views.edit(active.id, toDefinition({ ...saved, ...rest }));
    if (q !== undefined) {
      void navigate({ search: (prev) => ({ ...prev, q: q || undefined }), replace: true });
    }
  };
  const select = (id: string) => {
    setNotice(false);
    setEverything(undefined);
    void navigate({ search: (prev) => ({ ...(prev.q ? { q: prev.q } : {}), view: id }) });
  };
  // The sheet edits the view itself, so it shows the view again, filters and all.
  const editView = () => {
    setEverything(undefined);
    setSheet(true);
  };
  const editCondition = () => {
    if (!active) return;
    setAdvanced({ view: active.id, open: true });
    setReveal(true);
    editView();
  };

  const setDraft = (id: string, text: string | undefined) => setDrafts((all) => ({ ...all, [id]: text }));

  // The view's condition is worked out by the server. Without its answer the view shows the
  // rest of its filters and says so, never an empty list.
  const expression = view.expression || undefined;
  const { matches, unanswered, retry: retryMatches } = useMatches(expression);
  const error = matches.error ?? unanswered?.error;
  const broken = expression ? expressionProblem(error) : undefined;
  const ids = useMemo(() => (matches.data ? new Set(matches.data) : undefined), [matches.data]);
  const unsupported = isUnsupported(error);
  const applied = expression && !broken && !unsupported ? ids : undefined;
  // Offline or with a busy server the answer may be long in coming: the rest of the view shows,
  // and goes on showing while the condition is asked again. A failure that may well be over in a
  // moment is waited out first, so nothing flashes up and away. A final failure has been said, so
  // asking again after it goes quiet for nothing.
  const trouble = unanswered && !unanswered.failed ? unanswered.error : undefined;
  const quiet = useQuietly(Boolean(unanswered), !onlineManager.isOnline() || Boolean(unanswered?.failed), expression);
  const held = quiet ? undefined : trouble;
  const failed = unanswered?.failed ? unanswered.error : (matches.error ?? undefined);
  // The works shown are those without the condition: the notice mustn't say they meet it.
  const without = Boolean(broken) || (!ids && Boolean(failed || held));
  const waiting = Boolean(expression) && matches.isPending && (!unanswered || quiet);
  // A condition that works needs no words above the works: the count and the filter button say it.
  const wrong = Boolean(broken || failed || held);
  const removeCondition = () => {
    if (!active || !saved.expression) return;
    setDraft(active.id, saved.expression);
    change({ expression: "" });
    // The button that was pressed goes away.
    filterButton.current?.focus();
  };

  const all = library.data ?? [];
  // What is read again while the page is looked at changes the numbers, not the cards' order.
  const { layout: _, unreadBadges: _u, downloadBadges: _d, continueButton: _c, ...choice } = view;
  const shown = useHeldOrder(
    viewLibrary(all, view, undefined, applied),
    (entry) => entry.work.id,
    JSON.stringify([active?.id, choice, applied !== undefined]),
    !library.isFetching && !waiting && !matches.isFetching,
  );
  const filtered = activeFilters(view);
  const unsearched = search.q ? viewLibrary(all, { ...view, q: undefined }, undefined, applied).length : shown.length;
  const noneMatch = applied !== undefined && !all.some((entry) => applied.has(entry.work.id));
  const label = filtered > 0 ? `Filter, sort and display (${filtered} filters on)` : "Filter, sort and display";
  const name = active?.name ?? FIRST_VIEW;
  const loading = library.isPending || views.query.isPending || waiting;
  useScrollPlace(loading, !loading && shown.length > 0);

  return (
    <>
      {/* One row: the view and count, the search (an icon on phones) and the sheet's button. */}
      <header className="mb-4 flex min-h-10 items-center gap-1 md:mb-6 md:gap-2">
        <div className={cn("mr-auto flex min-w-0 items-baseline gap-2", searching && "hidden md:flex")}>
          {active && list ? (
            <ViewSwitcher
              name={name}
              views={list}
              activeId={active.id}
              onSelect={select}
              onNew={() => setCreating(true)}
              onManage={() => setManaging(true)}
            />
          ) : (
            <h1 className="truncate text-2xl font-semibold tracking-tight">{name}</h1>
          )}
          {library.data && !waiting ? (
            <span className="shrink-0 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {shown.length === all.length
                ? `${all.length} ${all.length === 1 ? "work" : "works"}`
                : `${shown.length} of ${all.length}`}
            </span>
          ) : null}
        </div>
        {all.length > 0 ? (
          <>
            <HeaderSearch
              label="Search your library"
              value={search.q ?? ""}
              onChange={(q) => change({ q })}
              onOpenChange={setSearching}
            />
            <Button
              ref={filterButton}
              variant="ghost"
              size="icon"
              aria-label={label}
              title={label}
              disabled={!active}
              className={cn(filtered > 0 && "text-primary")}
              onClick={editView}
            >
              <ListFilter aria-hidden />
            </Button>
          </>
        ) : null}
      </header>
      {notice ? (
        <div
          role="status"
          className="mb-4 flex items-start gap-3 rounded-lg border bg-card px-4 py-3 text-sm text-card-foreground"
        >
          <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <p className="flex-1">That view isn't one of yours, or it was deleted. Here is your default view.</p>
          <Button
            variant="ghost"
            size="icon"
            className="-my-1.5 size-7"
            aria-label="Dismiss"
            onClick={() => setNotice(false)}
          >
            <X aria-hidden />
          </Button>
        </div>
      ) : null}
      {showingEverything ? (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-4 py-2 text-sm text-card-foreground"
        >
          <p className="min-w-0 flex-1">Showing everything, without this view's filters.</p>
          <Button variant="outline" size="sm" className="max-w-full" onClick={() => setEverything(undefined)}>
            <ArrowLeft aria-hidden />
            <span className="truncate">Back to {active.name}</span>
          </Button>
        </div>
      ) : null}
      {expression && wrong && !unsupported && active ? (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-2 text-sm text-card-foreground">
          <div className="min-w-0 flex-1 basis-48">
            <p>
              {without ? "This view's condition: " : "Only works for which "}
              <code className="rounded bg-muted px-1 font-mono text-xs break-all">{expression}</code>
              {without ? "" : " is true."}
            </p>
            {broken ? (
              <p role="alert" className="text-destructive">
                This condition can't be used, so it isn't applied: {broken.message}
              </p>
            ) : failed ? (
              <p role="alert" className="text-destructive">
                {ids ? "This may be out of date" : "Showing the view without it for now"}: {errorMessage(failed)}
              </p>
            ) : (
              <p role="status" className="text-warning">
                Showing the view without it for now: {errorMessage(held)}
              </p>
            )}
          </div>
          {(failed && !broken) || held ? (
            <Button variant="outline" size="sm" onClick={retryMatches}>
              Try again
            </Button>
          ) : null}
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={editCondition} aria-label="Edit condition">
              Edit
            </Button>
            <Button variant="ghost" size="sm" aria-label="Remove condition" onClick={removeCondition}>
              Remove
            </Button>
          </div>
        </div>
      ) : null}
      {views.query.error ? (
        <ErrorAlert
          error={views.query.error}
          title="Your library views didn't load"
          onRetry={() => void views.query.refetch()}
        />
      ) : null}
      {library.error ? <ErrorAlert error={library.error} onRetry={() => void library.refetch()} /> : null}
      {library.isPending || views.query.isPending || waiting ? <Loading /> : null}
      {library.data?.length === 0 ? (
        <EmptyState icon={<LibraryBig />} title="Your library is empty">
          <p>Find works in the catalogue and add them here.</p>
          <Button asChild className="mt-4">
            <Link to="/browse">Browse the catalogue</Link>
          </Button>
        </EmptyState>
      ) : null}
      {!views.query.isPending && !waiting && all.length > 0 && shown.length === 0 ? (
        search.q && unsearched > 0 ? (
          <EmptyState icon={<Search />} title="Nothing matches">
            <Button variant="link" onClick={() => change({ q: "" })}>
              Clear the search
            </Button>
          </EmptyState>
        ) : (
          <EmptyState
            icon={<Search />}
            title={noneMatch ? "Nothing matches this view's condition" : "Nothing in this view"}
          >
            {applied ? (
              <p>
                {noneMatch ? "It shows only works for which " : "It also has a condition: only works for which "}
                <code className="rounded bg-muted px-1 font-mono text-xs break-all">{expression}</code> is true.
              </p>
            ) : null}
            {active ? (
              <div className="mt-2 flex flex-wrap justify-center gap-2">
                {noneMatch ? null : (
                  <Button variant="outline" onClick={editView}>
                    Edit view
                  </Button>
                )}
                {applied ? (
                  <Button variant="outline" onClick={editCondition}>
                    Edit condition
                  </Button>
                ) : null}
                {filtered > 0 ? <Button onClick={() => setEverything(active.id)}>Show everything</Button> : null}
              </div>
            ) : null}
          </EmptyState>
        )
      ) : null}
      {views.query.isPending || waiting ? null : shown.length > 0 && view.layout === "list" ? (
        <VirtualList
          label="Library"
          className="overflow-hidden rounded-xl border bg-card"
          items={shown}
          getKey={(entry) => entry.work.id}
          estimateSize={72}
          renderItem={(entry) => <LibraryRow entry={entry} view={view} />}
        />
      ) : !waiting && shown.length > 0 ? (
        <VirtualGrid
          items={shown}
          getKey={(entry) => entry.work.id}
          {...(view.layout === "compact" ? { estimateRowHeight: (width: number) => width * 1.5, gap: 10 } : {})}
          renderItem={(entry) => <LibraryCard entry={entry} view={view} compact={view.layout === "compact"} />}
        />
      ) : null}
      {active ? (
        <LibrarySheet
          open={sheet}
          onOpenChange={(open) => {
            setSheet(open);
            if (!open) setReveal(false);
          }}
          name={active.name}
          view={view}
          entries={all}
          ceiling={ceiling}
          isDefault={active.default}
          onChange={change}
          onReset={() => {
            setDraft(active.id, undefined);
            // Removing a condition takes saying so.
            const expression = saved.expression === undefined ? {} : { expression: "" };
            views.edit(active.id, toDefinition({ ...DEFAULT_VIEW, ...expression }));
          }}
          condition={{
            saved: saved.expression ?? "",
            draft: drafts[active.id],
            open: advanced?.view === active.id ? advanced.open : Boolean(saved.expression || drafts[active.id]),
            onOpenChange: (open) => setAdvanced({ view: active.id, open }),
            onDraft: (text) => setDraft(active.id, text),
            reveal,
          }}
        />
      ) : null}
      <NewViewDialog
        open={creating}
        onOpenChange={setCreating}
        views={views}
        current={active ? { name: active.name, definition: active.definition } : undefined}
        onCreated={(created) => {
          select(created.id);
          setSheet(true);
        }}
      />
      <ManageViewsSheet open={managing} onOpenChange={setManaging} views={views} />
    </>
  );
}
