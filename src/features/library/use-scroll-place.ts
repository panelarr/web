// SPDX-License-Identifier: GPL-3.0-or-later

import { useElementScrollRestoration } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

/**
 * After a reload, the router puts the library's scroll place back while there is nothing to
 * scroll yet, and it is lost. This puts it back once the works show: `loading` is whether they
 * weren't there yet, `ready` that some show. It is for that load only: a later search or view
 * starts where the person is.
 */
export function useScrollPlace(loading: boolean, ready: boolean): void {
  const saved = useElementScrollRestoration({ getElement: () => window });
  const lost = useRef(loading ? saved?.scrollY : undefined);
  useEffect(() => {
    if (loading) return;
    // Used once, and given up when loading ends with nothing to show.
    const y = lost.current;
    lost.current = undefined;
    if (!y || !ready) return;
    // After the grid has measured itself and has its height.
    const frame = requestAnimationFrame(() => {
      // Not under somebody who has scrolled meanwhile.
      if (window.scrollY === 0) window.scrollTo(0, y);
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, ready]);
}
