// SPDX-License-Identifier: GPL-3.0-or-later

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScrollPlace } from "./use-scroll-place";

vi.mock("@tanstack/react-router", () => ({ useElementScrollRestoration: () => ({ scrollX: 0, scrollY: 700 }) }));

/** The library as a reload opens it: still loading. */
function reloaded() {
  return renderHook(({ loading, ready }) => useScrollPlace(loading, ready), {
    initialProps: { loading: true, ready: false },
  });
}

describe("the library's scroll place after a reload", () => {
  const scrollTo = vi.fn();
  beforeEach(() => {
    scrollTo.mockClear();
    vi.stubGlobal("scrollTo", scrollTo);
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
      run(0);
      return 0;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("comes back once the works show, and not after a search that found nothing", () => {
    const hook = reloaded();
    hook.rerender({ loading: false, ready: true });
    expect(scrollTo.mock.calls).toEqual([[0, 700]]);
    hook.rerender({ loading: false, ready: false });
    hook.rerender({ loading: false, ready: true });
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it("is given up when the view opened shows nothing", () => {
    const hook = reloaded();
    hook.rerender({ loading: false, ready: false });
    hook.rerender({ loading: false, ready: true });
    // Nor after another view's condition has been asked.
    hook.rerender({ loading: true, ready: false });
    hook.rerender({ loading: false, ready: true });
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
