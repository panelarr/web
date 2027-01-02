// SPDX-License-Identifier: GPL-3.0-or-later

import { act, createEvent, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";
import { HOLD_MS } from "./back-button";

function seed() {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  for (const source of db().sources) source.health = { status: "ok" };
  addToLibrary(user, "ent_1000");
  tickMatching(db());
  const work = db().works[0];
  const chapter = work && unifiedChapters(db(), work.id, user.id)[0]?.chapter;
  if (!work || !chapter) throw new Error("no chapter");
  return { work, chapter };
}

let ctx: ReturnType<typeof seed>;
beforeEach(() => {
  localStorage.clear();
  ctx = seed();
});

type App = Awaited<ReturnType<typeof renderApp>>;
const go = ({ router }: App, path: string) => act(async () => router.history.push(path));
const at = (app: App, path: string) => waitFor(() => expect(app.router.state.location.href).toBe(path));
const arrow = () => screen.findByRole("link", { name: "Close the reader" });
const hold = async (element: HTMLElement) => {
  fireEvent.pointerDown(element, { button: 0, pointerType: "touch" });
  await act(() => new Promise((resolve) => setTimeout(resolve, HOLD_MS + 50)));
  fireEvent.pointerUp(element, { pointerType: "touch" });
  fireEvent.click(element);
};
/** Keeps the page's thread busy: no timer runs meanwhile. */
const busy = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};
const series = () => `/works/${ctx.work.id}`;
const reader = () => `/read/${ctx.chapter.id}`;

/** The library as searched, the series, then the reader. */
async function readFromLibrary() {
  const app = await renderApp("/?q=lantern");
  await go(app, series());
  await go(app, reader());
  return app;
}

describe("the reader's back arrow", () => {
  it("leaves for the series page on a tap, without waiting", async () => {
    const app = await readFromLibrary();
    const element = await arrow();
    fireEvent.pointerDown(element, { button: 0, pointerType: "touch" });
    fireEvent.pointerUp(element, { pointerType: "touch" });
    fireEvent.click(element);
    await at(app, series());
    expect(await screen.findByText(/hold the reader's back arrow/)).toBeInTheDocument();
  });

  it("goes back to the library as it was left when held", async () => {
    const app = await readFromLibrary();
    await hold(await arrow());
    await at(app, "/?q=lantern");
    // Its own entry, not a new one.
    expect(app.router.history.location.state.__TSR_index).toBe(0);
  });

  it("opens the library while the finger is still down", async () => {
    const app = await readFromLibrary();
    fireEvent.pointerDown(await arrow(), { button: 0, pointerType: "touch" });
    await at(app, "/?q=lantern");
  });

  it("counts a hold whose release is handled before the late timer", async () => {
    const app = await readFromLibrary();
    const element = await arrow();
    fireEvent.pointerDown(element, { button: 0, pointerType: "touch" });
    busy(HOLD_MS + 50);
    fireEvent.pointerUp(element, { pointerType: "touch" });
    fireEvent.click(element);
    await at(app, "/?q=lantern");
  });

  it("keeps a tap a tap when the late timer runs before its release", async () => {
    const app = await readFromLibrary();
    const element = await arrow();
    fireEvent.pointerDown(element, { button: 0, pointerType: "touch" });
    // The finger lifts now, but the page gets to it only after being busy.
    const up = createEvent.pointerUp(element, { pointerType: "touch" });
    busy(HOLD_MS + 50);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent(element, up);
    fireEvent.click(element);
    await at(app, series());
  });

  it("still knows where the library is after a reload", async () => {
    const before = await readFromLibrary();
    await arrow();
    before.unmount();
    const app = await renderApp(undefined, before.router.history);
    await hold(await arrow());
    await at(app, "/?q=lantern");
    expect(app.router.history.location.state.__TSR_index).toBe(0);
  });

  it("doesn't go back by another history's indices after a typed address", async () => {
    const before = await readFromLibrary();
    await arrow();
    before.unmount();
    // An address typed in the tab counts its entries from 0 again.
    const typed = await renderApp("/");
    typed.unmount();
    // Back to the reader, which loads the page anew.
    const app = await renderApp(undefined, before.router.history);
    await hold(await arrow());
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/"));
    expect(app.router.history.location.state.__TSR_index).toBe(2);
  });

  it("opens the library in the reader's place when it isn't below", async () => {
    const app = await renderApp(reader());
    await hold(await arrow());
    await at(app, "/");
  });

  it("has the library in its menu, for keyboards", async () => {
    const app = await readFromLibrary();
    (await screen.findByRole("button", { name: "More" })).focus();
    await userEvent.keyboard("{Enter}");
    (await screen.findByRole("menuitem", { name: "Library" })).focus();
    await userEvent.keyboard("{Enter}");
    await at(app, "/?q=lantern");
  });
});
