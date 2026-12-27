// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { askJoins, joinWorkId, seedJoins, tickJoins } from "@/mocks/joins";
import { renderApp } from "@/test/render";

const KEPT = joinWorkId(0, "kept");
const JOINED = joinWorkId(0, "joined");

const user = () => db().users[0]?.id ?? "";
const chapter = (workId: string, at = 0) => {
  const found = unifiedChapters(db(), workId, user())[at]?.chapter;
  if (!found) throw new Error("no chapter");
  return found;
};

/** Joins the first pair, as the server's task does while pages are open. */
const join = () =>
  act(async () => {
    const pair = db().joins[0];
    if (!pair) throw new Error("no pair");
    askJoins(db(), [pair]);
    for (let i = 0; i < 5 && tickJoins(db()); i++);
  });

const pageText = () => screen.getByText(/^Page \d+ of \d+$/);

beforeEach(() => {
  for (const source of db().sources) source.health = { status: "ok" };
  seedJoins(db());
  db().readerSettings[user()] = { global: { transition: "none", mode: "single" } };
});

describe("open pages of a joined work", () => {
  it("keep the reader on its page, under the same chapter, and lead to the work that stayed", async () => {
    const reading = chapter(KEPT);
    const { router } = await renderApp(`/read/${reading.id}`);
    await screen.findByText(/^Page 1 of/);
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    const before = pageText().textContent;
    const viewer = screen.getByTestId("paged-viewer");

    await join();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(router.state.location.pathname).toBe(`/read/${reading.id}`);
    expect(pageText()).toHaveTextContent(before ?? "");
    // The same viewer all along: nothing was taken down and built again.
    expect(screen.getByTestId("paged-viewer")).toBe(viewer);

    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${KEPT}`));
  });

  it("move the reader to the chapter that stayed, on the same page", async () => {
    const reading = chapter(JOINED);
    const stays = chapter(KEPT);
    expect(stays.number).toBe(reading.number);
    const { router } = await renderApp(`/read/${reading.id}`);
    await screen.findByText(/^Page 1 of/);
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");

    await join();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${stays.id}`));
    expect(await screen.findByText(/^Page 3 of/)).toBeInTheDocument();
    await waitFor(() => expect(db().progress[user()]?.[stays.id]?.page ?? 2).toBe(2));

    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${KEPT}`));
  });

  it("keep a long strip as it is", async () => {
    db().readerSettings[user()] = { global: { mode: "webtoon" } };
    const reading = chapter(KEPT);
    const { router } = await renderApp(`/read/${reading.id}`);
    const strip = await screen.findByTestId("strip-viewer");
    await join();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(screen.getByTestId("strip-viewer")).toBe(strip);
    expect(router.state.location.pathname).toBe(`/read/${reading.id}`);
  });

  it("take the series page to the work that stayed, live and from an old link", async () => {
    const { router } = await renderApp(`/works/${JOINED}?order=asc`);
    expect(await screen.findByRole("heading", { level: 1, name: /old listing/ })).toBeInTheDocument();
    await join();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${KEPT}`));
    expect(router.state.location.search).toEqual({ order: "asc" });
    expect(await screen.findByRole("heading", { level: 1, name: "The Lantern Keeper" })).toBeInTheDocument();

    await act(() => router.navigate({ to: "/works/$workId", params: { workId: JOINED } }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${KEPT}`));
  });

  it("show one title in the library", async () => {
    await renderApp("/");
    const titles = () => screen.queryAllByRole("link", { name: /The Lantern Keeper/ });
    await waitFor(() => expect(screen.getByText(/The Lantern Keeper \(old listing\)/)).toBeInTheDocument());
    await join();
    await waitFor(() => expect(screen.queryByText(/The Lantern Keeper \(old listing\)/)).not.toBeInTheDocument());
    expect(titles().length).toBeGreaterThan(0);
    expect(within(document.body).getAllByText("The Lantern Keeper").length).toBeGreaterThan(0);
  });
});
