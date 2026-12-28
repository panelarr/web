// SPDX-License-Identifier: GPL-3.0-or-later

import { ImageOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { errorFromResponse } from "@/api/errors";
import { serverUrl } from "@/lib/server-url";
import { cn } from "@/lib/utils";

/** A cover at the usual 2:3 shape, loaded lazily from the server. */
export function Cover({
  url,
  title,
  className,
  eager,
}: {
  url?: string | undefined;
  title: string;
  className?: string;
  eager?: boolean;
}) {
  return (
    <div className={cn("relative aspect-[2/3] overflow-hidden rounded-lg bg-muted", className)}>
      {/* Keyed by the URL: when a row is re-rendered in place for another series (the attached
          series after a pick, a list that changed), the image starts over. Changing an <img>'s
          src keeps the old picture on screen until the new one loads, which put one series'
          cover next to another's title. */}
      <CoverImage key={url ?? ""} url={url} title={title} eager={eager} />
    </div>
  );
}

/**
 * A source's image waits for its turn in the source's limits, and is refused with `429` when that
 * doesn't come. An `<img>` can't tell that from a dead link, so a source's cover that failed is
 * asked for again with `fetch`, which can: `tries` times at most, the first after `first`
 * milliseconds and the others as `Retry-After` says, up to `most`.
 */
export const RETRY = { tries: 3, first: 3000, most: 60_000 };

const fromSource = (url: string) => /\/sources\/[^/]+\/image\?/.test(url);

function CoverImage({ url, title, eager }: { url?: string | undefined; title: string; eager?: boolean | undefined }) {
  const [state, setState] = useState<"loading" | "loaded" | "asking" | "failed">(url ? "loading" : "failed");
  const asked = useRef(0);
  const place = useRef<HTMLDivElement>(null);
  const src = serverUrl(url);
  useEffect(() => {
    if (state !== "asking" || !src || !place.current) return;
    const element = place.current;
    const abort = new AbortController();
    const { signal } = abort;
    void (async () => {
      let wait = RETRY.first;
      while (asked.current < RETRY.tries) {
        await new Promise((done) => setTimeout(done, wait));
        // Only a cover on screen takes a turn from the source.
        await onScreen(element, signal);
        if (signal.aborted) return;
        asked.current++;
        // Low priority: a busy source's retries wait behind the app's own calls, not in front of them.
        const response = await fetch(src, { signal, priority: "low" });
        // Read to the end, so the image that follows comes from the browser's cache.
        if (response.ok) return response.blob().then(() => setState("loading"));
        if (response.status !== 429) break;
        const { retryAfter } = await errorFromResponse(response);
        wait = Math.min(retryAfter ? retryAfter * 1000 : RETRY.first, RETRY.most);
      }
      setState("failed");
    })().catch(() => {
      if (!signal.aborted) setState("failed");
    });
    return () => abort.abort();
  }, [state, src]);
  if (state === "asking") return <div ref={place} className="size-full" />;
  return src && state !== "failed" ? (
    <img
      src={src}
      alt={`Cover of ${title}`}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      onLoad={() => setState("loaded")}
      onError={() => setState(fromSource(src) && asked.current < RETRY.tries ? "asking" : "failed")}
      className={cn(
        "size-full object-cover transition-opacity duration-300",
        state === "loaded" ? "opacity-100" : "opacity-0",
      )}
    />
  ) : (
    <div className="flex size-full items-center justify-center text-muted-foreground">
      <ImageOff className="size-6" aria-label={`No cover for ${title}`} />
    </div>
  );
}

/** Resolves once `element` is on screen, or at once where that can't be told. */
function onScreen(element: Element, signal: AbortSignal): Promise<void> {
  if (typeof IntersectionObserver === "undefined") return Promise.resolve();
  return new Promise((done) => {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      done();
    });
    observer.observe(element);
    signal.addEventListener("abort", () => observer.disconnect());
  });
}
