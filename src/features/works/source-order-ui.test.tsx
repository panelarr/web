// SPDX-License-Identifier: GPL-3.0-or-later

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { saveMove } from "./source-order";

/** A manga on two sources, the chosen one of its first chapter first in the order. */
function seed() {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  for (const source of db().sources) source.health = { status: "ok" };
  addToLibrary(user, "ent_1000");
  tickMatching(db());
  const work = db().works.find((w) => w.entry_id === "ent_1000");
  if (!work) throw new Error("no work");
  for (const row of db().matching[work.id] ?? []) {
    const [found] = row.candidates;
    if (row.attached || !found) continue;
    row.attached = { ...found, state: "attached" };
    row.candidates = row.candidates.slice(1);
  }
  const series = (db().matching[work.id] ?? []).flatMap((r) =>
    r.attached ? [{ ...r.attached, name: r.source.name, row: r }] : [],
  );
  const chapter = unifiedChapters(db(), work.id, user.id).find((c) => c.variants.length > 1);
  const chosen = chapter?.chapter.chosen;
  const other = chapter?.variants.find((v) => v.id !== chosen?.id);
  const top = series.find((s) => s.id === chosen?.series_id);
  const bottom = series.find((s) => s.id === other?.series_id);
  if (!chapter || !chosen || !other || !top || !bottom) throw new Error("need two copies");
  (top.row.attached as { priority: number }).priority = 10;
  return { user, work, chapter: chapter.chapter, chosen, other, top, bottom };
}

let ctx: ReturnType<typeof seed>;
beforeEach(() => {
  localStorage.clear();
  ctx = seed();
});

const priority = (id: string) =>
  (db().matching[ctx.work.id] ?? []).find((r) => r.attached?.id === id)?.attached?.priority;
const setPriority = (id: string, value: number) => {
  const row = (db().matching[ctx.work.id] ?? []).find((r) => r.attached?.id === id);
  if (row?.attached) row.attached.priority = value;
};
const list = () => screen.findByRole("list", { name: "Source order" });
const names = async () =>
  within(await list())
    .getAllByRole("listitem")
    .map((item) => (item.textContent?.includes(ctx.top.name) ? "top" : "bottom"));
const sourcesTab = () => renderApp(`/works/${ctx.work.id}?tab=sources`);

/** Counts the writes, letting them through. */
function writes() {
  const seen: number[] = [];
  server.use(
    http.patch(mockUrl("/works/{work_id}/series/{series_id}"), async ({ request }) => {
      seen.push(((await request.clone().json()) as { priority: number }).priority);
    }),
  );
  return seen;
}

describe("the source order", () => {
  it("moves a source by keyboard, keeps the keyboard, saves once and undoes", async () => {
    const seen = writes();
    await sourcesTab();
    expect(await names()).toEqual(["top", "bottom"]);
    const up = screen.getByRole("button", { name: `Move ${ctx.bottom.name} up` });
    up.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByText(`${ctx.bottom.name} is now 1 of 2. Saved.`);
    expect(await names()).toEqual(["bottom", "top"]);
    expect(seen).toHaveLength(1);
    expect(priority(ctx.bottom.id)).toBeGreaterThan(priority(ctx.top.id) as number);
    expect(up).toHaveFocus();
    // At the top now: another press writes nothing.
    await userEvent.keyboard("{Enter}");
    expect(seen).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText("The order is as it was before.");
    expect(await names()).toEqual(["top", "bottom"]);
    expect(priority(ctx.bottom.id)).toBe(0);
    expect(priority(ctx.top.id)).toBe(10);
  });

  it("applies a move to the order as it is by then, and won't undo over a later change", async () => {
    await sourcesTab();
    await list();
    // Changed elsewhere without this page hearing of it.
    setPriority(ctx.bottom.id, 20);
    await userEvent.click(screen.getByRole("button", { name: `Move ${ctx.top.name} down` }));
    await waitFor(async () => expect(await names()).toEqual(["bottom", "top"]));
    expect(priority(ctx.bottom.id)).toBe(20);
    await userEvent.click(screen.getByRole("button", { name: `Use ${ctx.top.name} first` }));
    await screen.findByText(`${ctx.top.name} is now 1 of 2. Saved.`);
    setPriority(ctx.top.id, 500);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText(/The sources changed meanwhile/);
    expect(priority(ctx.top.id)).toBe(500);
  });

  it("shows what the server has when saving fails half way", async () => {
    setPriority(ctx.top.id, -5);
    setPriority(ctx.bottom.id, -5);
    let calls = 0;
    server.use(
      http.patch(mockUrl("/works/{work_id}/series/{series_id}"), () => {
        calls += 1;
        // The first write goes through; the second, and putting back, fail.
        return calls > 1 ? problem(500, "internal", "Broken") : undefined;
      }),
    );
    await sourcesTab();
    await list();
    const shown = (await names())[1] === "top" ? ctx.top : ctx.bottom;
    await userEvent.click(screen.getByRole("button", { name: `Move ${shown.name} up` }));
    await screen.findByText(/The order wasn't saved: .* It shows as the server has it now/);
    expect(calls).toBe(4);
    // One write stuck: the list follows it rather than the order from before.
    expect([priority(ctx.top.id), priority(ctx.bottom.id)]).toContain(10);
    const first = (priority(ctx.top.id) as number) > (priority(ctx.bottom.id) as number) ? "top" : "bottom";
    expect((await names())[0]).toBe(first);
  });

  it("puts the old order back when a save fails", async () => {
    server.use(http.patch(mockUrl("/works/{work_id}/series/{series_id}"), () => HttpResponse.error(), { once: true }));
    await sourcesTab();
    await list();
    await userEvent.click(screen.getByRole("button", { name: `Move ${ctx.bottom.name} up` }));
    await screen.findByText(/The order wasn't saved/);
    expect(await names()).toEqual(["top", "bottom"]);
    expect(priority(ctx.bottom.id)).toBe(0);
  });

  it("saves one move at a time without Web Locks (plain http)", async () => {
    // jsdom has none, as a page that isn't a secure context.
    expect(navigator.locks).toBeUndefined();
    const seen = writes();
    const move = { id: ctx.bottom.id, first: true } as const;
    const [a, b] = await Promise.all([saveMove(ctx.work.id, move), saveMove(ctx.work.id, move)]);
    // The second read the first one's order, and had nothing left to do.
    expect([a.length, b.length]).toEqual([2, 0]);
    expect(seen).toHaveLength(1);
  });

  it("drags by the handle", async () => {
    await sourcesTab();
    const items = within(await list()).getAllByRole("listitem");
    items.forEach((item, i) => {
      item.getBoundingClientRect = () => ({ top: i * 50, height: 40 }) as DOMRect;
    });
    const handle = items[1]?.querySelector("[data-drag-handle]") as HTMLElement;
    fireEvent.pointerDown(handle, { button: 0, clientY: 70 });
    fireEvent.pointerMove(window, { clientY: 5 });
    fireEvent.pointerUp(window);
    await screen.findByText(`${ctx.bottom.name} is now 1 of 2. Saved.`);
  });

  it("is shown without controls to someone who may not change it", async () => {
    Object.assign(ctx.user, { role: "user", grants: { ...ctx.user.grants, may_manage_matches: false } });
    await sourcesTab();
    expect(await names()).toEqual(["top", "bottom"]);
    expect(within(await list()).queryByRole("button")).not.toBeInTheDocument();
    expect((await list()).querySelector("[data-drag-handle]")).toBeNull();
    expect(within(await list()).getByText("Used first")).toBeInTheDocument();
  });
});

describe("pinning a copy", () => {
  const copies = async () => {
    const chapters = await screen.findByRole("list", { name: "Chapters" });
    await userEvent.click(within(chapters).getAllByRole("button", { name: /copies of/ })[0] as HTMLElement);
  };
  const offer = { name: "Use this source first for the whole work" };
  const open = () => renderApp(`/works/${ctx.work.id}?order=asc`);

  it("offers its source first, saying what that changes, and does nothing by itself", async () => {
    const seen = writes();
    await open();
    await copies();
    expect(screen.queryByRole("button", offer)).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Use this copy" }));
    const button = await screen.findByRole("button", offer);
    expect(screen.getByText(/to the top of this work's sources/)).toBeInTheDocument();
    expect(seen).toHaveLength(0);
    await userEvent.click(button);
    await screen.findByText(`${ctx.other.source_name} is now first for this work. Saved.`);
    expect(screen.queryByRole("button", offer)).not.toBeInTheDocument();
    expect(priority(ctx.bottom.id)).toBeGreaterThan(10);
  });

  it("says that the download is still what's read, there and in the reader", async () => {
    db().downloaded.push(ctx.chapter.id);
    const app = await open();
    await copies();
    const note = /downloaded file \(.+\) is still shown/;
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Use this copy" }));
    expect(await screen.findByText(note)).toBeInTheDocument();
    await act(async () => app.router.history.push(`/read/${ctx.chapter.id}`));
    await screen.findByText(/^Page \d+ of \d+$/);
    expect(await screen.findByText(note)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete the download" }));
    await waitFor(() => expect(screen.queryByText(note)).not.toBeInTheDocument());
    expect(db().downloaded).not.toContain(ctx.chapter.id);
  });

  it("says nothing about a download that is simply read", async () => {
    db().downloaded.push(ctx.chapter.id);
    await renderApp(`/read/${ctx.chapter.id}`);
    await screen.findByText(/^Page \d+ of \d+$/);
    expect(screen.queryByText(/is still shown/)).not.toBeInTheDocument();
    act(() => emit("work.updated", { work_id: ctx.work.id }));
  });
});
