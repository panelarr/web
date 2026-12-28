// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { useSearchSources } from "./search";

const tab =
  "rounded-full border px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring data-[status=active]:border-primary data-[status=active]:bg-primary data-[status=active]:text-primary-foreground hover:not-data-[status=active]:bg-accent";

/** Catalogue and Sources; nothing for somebody who has no source to search. */
export function BrowseTabs() {
  const sources = useSearchSources();
  if (!sources.data?.sources.length) return null;
  return (
    <nav aria-label="Browse" className="mb-4 flex flex-wrap gap-2">
      <Link to="/browse" activeOptions={{ exact: true, includeSearch: false }} className={tab}>
        Catalogue
      </Link>
      <Link to="/browse/sources" activeOptions={{ includeSearch: false }} className={tab}>
        Sources
      </Link>
    </nav>
  );
}
