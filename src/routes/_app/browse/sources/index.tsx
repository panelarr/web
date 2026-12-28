// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { Plug, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { useIsAdmin } from "@/auth/session";
import { SearchInput } from "@/components/search-input";
import { EmptyState, ErrorAlert, Loading, PageHeader } from "@/components/states";
import { Button } from "@/components/ui/button";
import { BrowseTabs } from "@/features/sources/browse-tabs";
import {
  rememberedSources,
  rememberSources,
  type SearchSource,
  searchAgain,
  useSearchSources,
} from "@/features/sources/search";
import { SourcePicker } from "@/features/sources/source-picker";
import { SourceResults } from "@/features/sources/source-results";

interface Submitted {
  q?: string;
  /** The sources asked. */
  s?: string[];
}

export const Route = createFileRoute("/_app/browse/sources/")({
  validateSearch: (search: Record<string, unknown>): Submitted => {
    const q = typeof search.q === "string" || typeof search.q === "number" ? String(search.q).slice(0, 200) : "";
    const s = Array.isArray(search.s) ? search.s.filter((id) => typeof id === "string").slice(0, 5) : [];
    return { ...(q ? { q } : {}), ...(s.length > 0 ? { s } : {}) };
  },
  // For those who may add series.
  beforeLoad: ({ context }) => {
    const { user } = context.me;
    if (user.role !== "admin" && !user.grants.may_add) throw redirect({ to: "/browse", replace: true });
  },
  component: SourcesPage,
});

function SourcesPage() {
  const sources = useSearchSources();
  return (
    <>
      <PageHeader title="Browse" description="Search your sources for a series to add." />
      <BrowseTabs />
      {sources.error ? <ErrorAlert error={sources.error} onRetry={() => void sources.refetch()} /> : null}
      {sources.isPending ? <Loading /> : null}
      {sources.data?.sources.length === 0 ? <NoSources /> : null}
      {sources.data?.sources.length ? <SourceSearch sources={sources.data.sources} /> : null}
    </>
  );
}

function NoSources() {
  const isAdmin = useIsAdmin();
  return (
    <EmptyState icon={<Plug />} title="No source to search">
      {isAdmin ? (
        <>
          Turn on a source that can search in{" "}
          <Link to="/admin/sources" className="underline underline-offset-4">
            Admin → Sources
          </Link>
          .
        </>
      ) : (
        "Ask your admin for access to a source. Meanwhile, the catalogue has works to add."
      )}
    </EmptyState>
  );
}

function SourceSearch({ sources }: { sources: SearchSource[] }) {
  const submitted = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const queryClient = useQueryClient();
  const [text, setText] = useState(submitted.q ?? "");
  // Back and forward change the address: show what it says.
  useEffect(() => setText(submitted.q ?? ""), [submitted.q]);
  const [chosen, setChosen] = useState(
    () => submitted.s ?? rememberedSources() ?? (sources.length <= 5 ? sources.map((s) => s.id) : []),
  );
  // Only those that can still be searched.
  const picked = chosen.filter((id) => sources.some((s) => s.id === id)).slice(0, 5);
  const asked = sources.filter((s) => submitted.s?.includes(s.id));
  const query = text.trim();

  return (
    <>
      <search className="mb-4 grid grid-cols-1 gap-3">
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!query || picked.length === 0) return;
            searchAgain(queryClient, query, picked);
            void navigate({ search: { q: query, s: picked }, replace: true });
          }}
        >
          <SearchInput
            icon
            enterKeyHint="search"
            aria-label="Search your sources"
            placeholder="Title of a series"
            maxLength={200}
            className="flex-1"
            inputClassName="h-10"
            value={text}
            onChange={setText}
            onClear={() => void navigate({ search: {}, replace: true })}
          />
          <Button type="submit" className="h-10" disabled={!query || picked.length === 0}>
            <Search aria-hidden />
            <span className="sr-only sm:not-sr-only">Search</span>
          </Button>
        </form>
        <SourcePicker
          sources={sources}
          picked={picked}
          onChange={(ids) => {
            setChosen(ids);
            rememberSources(ids);
          }}
        />
      </search>
      {submitted.q && asked.length > 0 ? (
        <div className="grid grid-cols-1 gap-8">
          {asked.map((source) => (
            <SourceResults key={source.id} source={source} query={submitted.q as string} />
          ))}
        </div>
      ) : (
        <EmptyState icon={<Search />} title={picked.length === 0 ? "Choose a source" : "Search your sources"}>
          {picked.length === 0
            ? "Pick which sources to ask, then search for a title."
            : "Type a title and press Enter. Each source answers for itself."}
        </EmptyState>
      )}
    </>
  );
}
