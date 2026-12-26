// SPDX-License-Identifier: GPL-3.0-or-later

import { Info, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { components } from "@/api/schema.gen";
import { cn } from "@/lib/utils";

type Source = Pick<components["schemas"]["SourceInfo"], "capabilities" | "health">;

/**
 * For admins: what a source needs from the optional browser service. A source that needs one has
 * the `needs_webview` capability, sent only while no browser is set up. When one is set up but
 * doesn't answer, the source's health reason is `WEBVIEW_UNAVAILABLE`. Any other reason, including
 * an old `NEEDS_WEBVIEW` without the capability, shows nothing here.
 */
export function WebviewHint({ source, className }: { source: Source; className?: string }) {
  const needs = source.capabilities.includes("needs_webview");
  const unavailable = source.health.reason === "WEBVIEW_UNAVAILABLE";
  if (!needs && !unavailable) return null;
  return (
    <div className={cn("grid gap-2", className)}>
      {needs ? (
        <Hint icon={<Info aria-hidden />} title="Needs a browser service.">
          Set up the optional browser service for this source's plugin so it can load its pages. Panelarr works without
          it.
        </Hint>
      ) : null}
      {unavailable ? (
        <Hint icon={<TriangleAlert aria-hidden />} title="The browser service isn't answering.">
          It is set up for this source, but it doesn't reply, so the source can't load its pages. Check that it's
          running.
        </Hint>
      ) : null}
    </div>
  );
}

function Hint({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
      <span className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">{icon}</span>
      <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
        <span className="font-medium text-foreground">{title}</span> {children}
      </p>
    </div>
  );
}
