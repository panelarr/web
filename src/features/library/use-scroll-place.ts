// SPDX-License-Identifier: GPL-3.0-or-later

import { useElementScrollRestoration } from "@tanstack/react-router";
import { useEffect, useState } from "react";

/**
 * After a reload, the router puts the library's scroll place back while there is nothing to
 * scroll yet, and it is lost. This puts it back once the works show: `loading` is whether they
 * weren't there when the page opened, `ready` that they are now.
 */
export function useScrollPlace(loading: boolean, ready: boolean): void {
  const saved = useElementScrollRestoration({ getElement: () => window });
  const [lost] = useState(() => (loading ? saved?.scrollY : undefined));
  useEffect(() => {
    if (!lost || !ready) return;
    // After the grid has measured itself and has its height.
    const frame = requestAnimationFrame(() => {
      // Not under somebody who has scrolled meanwhile.
      if (window.scrollY === 0) window.scrollTo(0, lost);
    });
    return () => cancelAnimationFrame(frame);
  }, [lost, ready]);
}
