// SPDX-License-Identifier: GPL-3.0-or-later

import type { QueryClient } from "@tanstack/react-query";
import { LIBRARY_INDEX_KEY } from "@/features/catalog/library-index";

/** The library is read again once events have paused this long... */
export const QUIET_MS = 2_000;
/** ...or this long after the first of them, if they don't pause. */
export const MAX_WAIT_MS = 15_000;

/**
 * Reading the whole library again is several large requests, so events don't ask for it one by
 * one. They mark it out of date, which the library page reads when it is next shown. While it
 * is shown, they're gathered into one read.
 */
export class LibraryRefresh {
  private shown = 0;
  /** An event came since the last read started. */
  private due = false;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private limit: ReturnType<typeof setTimeout> | undefined;
  private unwatch: (() => void) | undefined;

  constructor(private readonly queryClient: QueryClient) {}

  /** Something the library shows has changed. */
  mark(): void {
    this.watch();
    this.due = true;
    this.invalidate("none");
    this.wait();
    this.limit ??= setTimeout(() => this.read(), MAX_WAIT_MS);
  }

  /** The library page is on screen until the returned function is called. */
  show(): () => void {
    this.shown++;
    return () => {
      this.shown--;
    };
  }

  /** The tab came back: what is due is read. */
  visible(): void {
    if (this.due) this.wait();
  }

  stop(): void {
    this.clear();
    this.due = false;
    this.unwatch?.();
    this.unwatch = undefined;
  }

  private wait(): void {
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.read(), QUIET_MS);
  }

  private clear(): void {
    clearTimeout(this.quiet);
    clearTimeout(this.limit);
    this.quiet = undefined;
    this.limit = undefined;
  }

  private read(): void {
    this.clear();
    if (!this.due) return;
    // A read under way may have passed the change already: after it, not instead of it.
    if (this.queryClient.isFetching({ queryKey: LIBRARY_INDEX_KEY }) > 0) {
      this.wait();
      return;
    }
    // Finishing such a read also took the mark off, so it is put on again either way. Not
    // shown, it stays due: `visible` reads it in a tab that comes back to the library.
    const onScreen = this.shown > 0 && document.visibilityState !== "hidden";
    this.invalidate(onScreen ? "active" : "none");
  }

  private invalidate(refetchType: "active" | "none"): void {
    void this.queryClient.invalidateQueries({ queryKey: LIBRARY_INDEX_KEY, refetchType });
  }

  /** A read that starts, whoever asked for it, has everything marked before it. */
  private watch(): void {
    this.unwatch ??= this.queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "fetch") return;
      // Only the list's own read: a condition's matches share the key's start, not its numbers.
      const { queryKey } = event.query;
      if (queryKey.length === LIBRARY_INDEX_KEY.length && queryKey[0] === LIBRARY_INDEX_KEY[0]) this.due = false;
    });
  }
}
