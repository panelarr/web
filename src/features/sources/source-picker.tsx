// SPDX-License-Identifier: GPL-3.0-or-later

import { ListChecks } from "lucide-react";
import { useId, useState } from "react";
import { escapeClearsSearchFirst, SearchInput } from "@/components/search-input";
import { SourceIcon } from "@/components/source-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { MAX_PICKED, type SearchSource } from "./search";

/** Which sources a search asks: a dialog, since there may be many. */
export function SourcePicker({
  sources,
  picked,
  onChange,
}: {
  sources: SearchSource[];
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  const [filter, setFilter] = useState("");
  const id = useId();
  const wanted = filter.trim().toLowerCase();
  const shown = sources.filter((s) => `${s.name} ${s.lang}`.toLowerCase().includes(wanted));
  const full = picked.length >= MAX_PICKED;
  const names = sources.filter((s) => picked.includes(s.id)).map((s) => `${s.name} (${s.lang.toUpperCase()})`);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Dialog onOpenChange={(open) => !open && setFilter("")}>
        <DialogTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <ListChecks aria-hidden />
            Choose sources
          </Button>
        </DialogTrigger>
        <DialogContent className="sm:max-w-md" onEscapeKeyDown={escapeClearsSearchFirst}>
          <DialogHeader>
            <DialogTitle>Choose sources</DialogTitle>
            <DialogDescription>
              Up to {MAX_PICKED} at a time. {picked.length} chosen.
            </DialogDescription>
          </DialogHeader>
          {sources.length > MAX_PICKED ? (
            <SearchInput
              icon
              aria-label="Find a source"
              placeholder="Find a source"
              value={filter}
              onChange={setFilter}
            />
          ) : null}
          <ul className="max-h-[50dvh] overflow-y-auto" aria-label="Sources">
            {shown.map((source) => {
              const checked = picked.includes(source.id);
              return (
                <li key={source.id}>
                  <label
                    htmlFor={`${id}-${source.id}`}
                    className="flex min-h-11 items-center gap-3 rounded-md px-1 hover:bg-accent has-[:disabled]:opacity-60"
                  >
                    <Checkbox
                      id={`${id}-${source.id}`}
                      checked={checked}
                      disabled={!checked && full}
                      onCheckedChange={(on) =>
                        onChange(on === true ? [...picked, source.id] : picked.filter((id) => id !== source.id))
                      }
                    />
                    <SourceIcon name={source.name} url={source.icon_url} className="size-6" />
                    <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{source.name}</span>
                    {source.health.status === "failing" ? <Badge variant="destructive">Failing</Badge> : null}
                    <Badge variant="outline" className="uppercase">
                      {source.lang}
                    </Badge>
                  </label>
                </li>
              );
            })}
          </ul>
          {shown.length === 0 ? <p className="text-sm text-muted-foreground">No source by that name.</p> : null}
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>
      <p className="min-w-0 flex-1 basis-40 text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {names.length > 0 ? names.join(", ") : "No source chosen."}
      </p>
    </div>
  );
}
