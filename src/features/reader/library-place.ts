// SPDX-License-Identifier: GPL-3.0-or-later

// Where the library is in this tab's history, so that the reader can go back to it as it was
// left (view, search, scroll).

import type { AnyRouter } from "@tanstack/react-router";

interface Places {
  /** The path of each history entry, by its index. */
  paths: string[];
  /** The router's key of each entry, to tell this history from another's with the same indices. */
  keys?: string[];
  /** The library's search when it was last shown. */
  search?: Record<string, unknown>;
}

/** Kept as long as the tab's history is: a reload, which phones do by themselves, loses neither. */
const KEY = "panelarr-library-place";

function remembered(): Places {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Places | null;
    if (kept && Array.isArray(kept.paths)) return kept;
  } catch {
    // Storage turned off, or not what was written: start over.
  }
  return { paths: [] };
}

function remember(seen: Places): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Storage turned off or full: kept in memory only.
  }
}

const places = new WeakMap<AnyRouter, Places>();

export function watchLibraryPlace(router: AnyRouter): void {
  const seen = remembered();
  places.set(router, seen);
  // An address typed in the tab counts entries from 0 again: after a page load the list holds
  // only if this entry is the one it has at that index.
  const { __TSR_index: at, __TSR_key: key } = router.history.location.state;
  if (seen.keys?.[at] !== key) seen.paths = [];
  const keys = seen.paths.length > 0 ? (seen.keys ?? []) : [];
  seen.keys = keys;
  router.subscribe("onResolved", ({ toLocation }) => {
    const index = toLocation.state.__TSR_index;
    // A new entry drops the ones ahead; going back keeps them, but only those below matter.
    seen.paths.length = Math.min(seen.paths.length, index + 1);
    seen.paths[index] = toLocation.pathname;
    keys.length = seen.paths.length;
    keys[index] = toLocation.state.__TSR_key ?? "";
    if (toLocation.pathname === "/") seen.search = toLocation.search;
    remember(seen);
  });
}

/** Back to the library's own entry when it is below this one; else opens it in this one's place. */
export function goToLibrary(router: AnyRouter): void {
  const seen = places.get(router);
  const here = router.history.location.state.__TSR_index;
  const there = seen ? seen.paths.lastIndexOf("/", here - 1) : -1;
  if (there >= 0 && here > 0) router.history.go(there - here);
  else void router.navigate({ to: "/", search: seen?.search ?? {}, replace: true });
}
