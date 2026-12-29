// SPDX-License-Identifier: GPL-3.0-or-later

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server } from "@/test/server";
import { Cover, RETRY } from "./cover";

describe("a cover", () => {
  it("starts over when it is given another series' image", () => {
    const { rerender } = render(<Cover url="/covers/a.jpg" title="Series A" />);
    const first = screen.getByRole("img", { name: "Cover of Series A" });
    fireEvent.load(first);
    expect(first).toHaveClass("opacity-100");

    // The same row now shows another series (a list re-rendered in place). Until its own cover
    // has loaded, nothing may be shown: a browser keeps painting the old image while a changed
    // src loads, which put one series' cover next to another's title.
    rerender(<Cover url="/covers/b.jpg" title="Series B" />);
    const second = screen.getByRole("img", { name: "Cover of Series B" });
    expect(second).not.toBe(first);
    expect(second).toHaveAttribute("src", expect.stringContaining("/covers/b.jpg"));
    expect(second).toHaveClass("opacity-0");
    fireEvent.load(second);
    expect(second).toHaveClass("opacity-100");
  });

  it("tries a new image after the previous one failed", () => {
    const { rerender } = render(<Cover url="/covers/broken.jpg" title="Series A" />);
    fireEvent.error(screen.getByRole("img", { name: "Cover of Series A" }));
    expect(screen.getByLabelText("No cover for Series A")).toBeInTheDocument();

    rerender(<Cover url="/covers/b.jpg" title="Series B" />);
    expect(screen.getByRole("img", { name: "Cover of Series B" })).toHaveAttribute(
      "src",
      expect.stringContaining("/covers/b.jpg"),
    );
  });
});

describe("a source's cover that failed", () => {
  const url = "/api/v1/sources/example/image?ref=a&sig=s";
  const before = { ...RETRY };
  beforeEach(() => void Object.assign(RETRY, { first: 10, most: 30 }));
  afterEach(() => {
    Object.assign(RETRY, before);
    vi.unstubAllGlobals();
  });

  /** The server answers what `status` says for each try, and `429` with a wait. */
  function answers(...status: number[]) {
    const calls: number[] = [];
    server.use(
      http.get("*/sources/:source/image", () => {
        const code = status[calls.length] ?? status.at(-1) ?? 200;
        calls.push(Date.now());
        return new HttpResponse(code === 200 ? "image" : null, { status: code, headers: { "Retry-After": "1" } });
      }),
    );
    return calls;
  }
  const fail = () => fireEvent.error(screen.getByRole("img", { name: "Cover of Series A" }));
  const gone = () => screen.findByLabelText("No cover for Series A");

  it("is asked for again after a refusal, waiting as Retry-After says, and shown", async () => {
    RETRY.most = 200;
    const calls = answers(429, 200);
    render(<Cover url={url} title="Series A" />);
    fail();
    const again = await screen.findByRole("img", { name: "Cover of Series A" });
    expect(calls).toHaveLength(2);
    // A second, cut to the longest wait.
    expect((calls[1] as number) - (calls[0] as number)).toBeGreaterThanOrEqual(190);
    fireEvent.load(again);
    expect(again).toHaveClass("opacity-100");
  });

  it("is given up after a few refusals", async () => {
    const calls = answers(429);
    render(<Cover url={url} title="Series A" />);
    fail();
    await gone();
    expect(calls).toHaveLength(RETRY.tries);
  });

  it("is given up at once when it isn't the source being busy", async () => {
    const calls = answers(404);
    render(<Cover url={url} title="Series A" />);
    fail();
    await gone();
    expect(calls).toHaveLength(1);
  });

  it("is given up when the image keeps failing though the server answers", async () => {
    const calls = answers(200);
    render(<Cover url={url} title="Series A" />);
    for (let i = 0; i < RETRY.tries; i++) {
      await screen.findByRole("img", { name: "Cover of Series A" });
      fail();
    }
    await screen.findByRole("img", { name: "Cover of Series A" });
    fail();
    await gone();
    expect(calls).toHaveLength(RETRY.tries);
  });

  it("is asked for only while it is on screen", async () => {
    let show = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(seen: (entries: object[]) => void) {
          show = () => seen([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const calls = answers(200);
    render(<Cover url={url} title="Series A" />);
    fail();
    await new Promise((done) => setTimeout(done, 60));
    expect(calls).toHaveLength(0);
    show();
    await screen.findByRole("img", { name: "Cover of Series A" });
    expect(calls).toHaveLength(1);
  });

  it("is asked for at a low priority, so the app's own calls aren't held up behind it", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    answers(200);
    render(<Cover url={url} title="Series A" />);
    fail();
    await screen.findByRole("img", { name: "Cover of Series A" });
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining("/sources/example/image"),
      expect.objectContaining({ priority: "low" }),
    );
    spy.mockRestore();
  });

  it("gives up its request when the page is left", async () => {
    RETRY.most = 300;
    const calls = answers(429);
    const { unmount } = render(<Cover url={url} title="Series A" />);
    fail();
    // Asked once; the next try would come after the 300 ms wait.
    await waitFor(() => expect(calls).toHaveLength(1), { interval: 1 });
    unmount();
    await new Promise((done) => setTimeout(done, 400));
    expect(calls).toHaveLength(1);
  });

  it("isn't asked for again when it isn't a source's", async () => {
    render(<Cover url="/api/v1/works/w/cover" title="Series A" />);
    fail();
    expect(screen.getByLabelText("No cover for Series A")).toBeInTheDocument();
  });
});
