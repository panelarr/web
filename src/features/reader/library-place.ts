// SPDX-License-Identifier: GPL-3.0-or-later

// Where the library is in this tab's history, so that the reader can go back to it as it was
// left (view, search, scroll).

import type { AnyRouter } from "@tanstack/react-router";

interface Places {
  /** The path of each history entry, by its index. */
  paths: string[];
  /** The library's search when it was last shown. */
  search?: Record<string, unknown>;
}

const places = new WeakMap<AnyRouter, Places>();

export function watchLibraryPlace(router: AnyRouter): void {
  const seen: Places = { paths: [] };
  places.set(router, seen);
  router.subscribe("onResolved", ({ toLocation }) => {
    const index = toLocation.state.__TSR_index;
    // A new entry drops the ones ahead; going back keeps them, but only those below matter.
    seen.paths.length = Math.min(seen.paths.length, index + 1);
    seen.paths[index] = toLocation.pathname;
    if (toLocation.pathname === "/") seen.search = toLocation.search;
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
