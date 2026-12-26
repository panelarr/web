// SPDX-License-Identifier: GPL-3.0-or-later

import { Info, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { components } from "@/api/schema.gen";
import { cn } from "@/lib/utils";

type Source = Pick<components["schemas"]["SourceInfo"], "capabilities" | "health">;

/**
 * For admins: what a source needs from the optional browser service. The `needs_webview`
 * capability is sent only while no browser is set up, and says the source needs one. The health
 * reason `WEBVIEW_UNAVAILABLE` is the result of the last check, when a browser was set up but
 * didn't answer; it can be left over after the browser was removed, so the capability wins and
 * only one hint shows. Any other reason, including an old `NEEDS_WEBVIEW` without the capability,
 * shows nothing here.
 */
export function WebviewHint({ source, className }: { source: Source; className?: string }) {
  const needs = source.capabilities.includes("needs_webview");
  const unavailable = source.health.reason === "WEBVIEW_UNAVAILABLE";
  if (!needs && !unavailable) return null;
  return (
    <div className={cn("grid gap-2", className)}>
      {needs ? (
        <Hint icon={<Info aria-hidden />} title="Needs a browser service.">
          Some or all of this source won't work without it. Set up the optional browser service for its plugin. Panelarr
          itself works without it.
        </Hint>
      ) : (
        <Hint icon={<TriangleAlert aria-hidden />} title="The browser service didn't answer.">
          It is set up, but it couldn't be reached when this source was last checked. Check that it's running, then
          check the source again.
        </Hint>
      )}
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
