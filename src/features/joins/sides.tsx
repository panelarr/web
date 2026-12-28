// SPDX-License-Identifier: GPL-3.0-or-later

import { Link } from "@tanstack/react-router";
import { $api } from "@/api/client";
import type { components } from "@/api/schema.gen";
import { Badge } from "@/components/ui/badge";
import { Cover } from "@/features/catalog/cover";
import { formatNumber } from "@/lib/format";

export type Join = components["schemas"]["WorkJoin"];
type Side = components["schemas"]["WorkJoinSide"];

/** The two titles of a pair, side by side on every screen, so they can be compared. */
export function Sides({ join }: { join: Join }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-6">
      <SideColumn side={join.kept} kept joined={join.state === "joined"} />
      <SideColumn side={join.joined} kept={false} joined={join.state === "joined"} />
    </div>
  );
}

function SideColumn({ side, kept, joined }: { side: Side; kept: boolean; joined: boolean }) {
  // Once joined, the other title's ID answers with the one that stayed: don't ask for it.
  const gone = joined && !kept;
  const work = $api.useQuery(
    "get",
    "/works/{work_id}",
    { params: { path: { work_id: side.work_id } } },
    { enabled: !gone },
  );
  const sources = work.data?.sources.filter((s) => s.attached) ?? [];
  const facts: Array<[string, number | undefined]> = [
    ["Followers", side.followers],
    ["Chapters", side.chapters],
    ["Files", side.files],
    ["Sources", side.sources],
  ];
  return (
    <section className="flex min-w-0 flex-col gap-2 text-sm" aria-label={kept ? "Stays" : "Joins it"}>
      <Badge variant={kept ? "default" : "outline"} className="self-start">
        {kept ? (joined ? "Stayed" : "Stays") : joined ? "Joined into it" : "Joins it"}
      </Badge>
      {side.unmatched ? (
        <Badge variant="outline" className="self-start">
          No metadata
        </Badge>
      ) : null}
      {gone ? null : <Cover url={work.data?.cover_url} title={side.title} className="w-20 rounded-md sm:w-24" />}
      {gone ? (
        <p className="font-medium [overflow-wrap:anywhere]">{side.title}</p>
      ) : (
        <Link
          to="/works/$workId"
          params={{ workId: side.work_id }}
          className="font-medium underline-offset-4 [overflow-wrap:anywhere] hover:underline"
        >
          {side.title}
        </Link>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs">
        {facts.map(([name, value]) =>
          value === undefined ? null : (
            <div key={name} className="contents">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="tabular-nums">{formatNumber(value)}</dd>
            </div>
          ),
        )}
      </dl>
      {sources.length > 0 ? (
        <ul className="grid gap-1 text-xs" aria-label={`Sources of ${side.title}`}>
          {sources.map((s) => (
            <li key={s.attached?.id} className="[overflow-wrap:anywhere]">
              <span className="font-medium">
                {s.source.name} <span className="font-normal uppercase">{s.source.lang}</span>
              </span>
              : {s.attached?.title}
            </li>
          ))}
        </ul>
      ) : null}
      {work.error ? <p className="text-xs text-muted-foreground">Its cover and sources didn't load.</p> : null}
    </section>
  );
}
