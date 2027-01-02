// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { $api } from "@/api/client";
import { shouldRetryOptionalMeta } from "@/api/query-client";
import { Cover } from "@/features/catalog/cover";
import { label, TYPE_LABELS } from "@/features/catalog/labels";
import type { ImportItem } from "./imports";

/** The work a title goes to, so a wrong match can be seen before (and after) it's imported. */
export function Match({ row, entryId, lead }: { row: ImportItem; entryId: string; lead: string }) {
  const entry = $api.useQuery(
    "get",
    "/catalog/entries/{entry_id}",
    { params: { path: { entry_id: entryId } } },
    { retry: shouldRetryOptionalMeta },
  );
  // While the catalogue doesn't answer, what the preview knew of it.
  const known = row.candidates.find((c) => c.entry_id === entryId);
  const title = entry.data?.title ?? known?.title;
  const authors = entry.data ? [...new Set(entry.data.credits.map((c) => c.name))] : (known?.authors ?? []);
  const type = entry.data?.type ?? known?.type;
  const details = [
    authors.slice(0, 3).join(", "),
    entry.data?.year ?? known?.year,
    type ? label(TYPE_LABELS, type) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (!title) {
    // As high as the cover, so a page of rows doesn't move as they arrive.
    return (
      <p className="min-h-15 text-xs text-muted-foreground">
        {entry.isPending ? "Looking up its work…" : "The catalogue can't show its work right now."}
      </p>
    );
  }
  return (
    <div className="flex items-center gap-2.5">
      <Cover url={entry.data?.cover?.url} title={title} className="w-10 shrink-0 rounded" />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="text-xs">
          {lead}{" "}
          <Link to="/catalog/$entryId" params={{ entryId }} className="font-medium underline underline-offset-4">
            {title}
          </Link>
        </p>
        {details ? <p className="text-xs text-muted-foreground">{details}</p> : null}
      </div>
    </div>
  );
}
