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

  it("says which sources further down are equal", async () => {
    const rows = db().matching[ctx.work.id] ?? [];
    const row = rows.find((r) => r.attached?.id === ctx.bottom.id);
    if (!row?.attached) throw new Error("no series");
    const id = "0c9e1b52-7a41-4d0e-9f6a-000000000077";
    rows.push({ ...row, source: { ...row.source, id: "zz", name: "Third" }, attached: { ...row.attached, id } });
    await sourcesTab();
    await list();
    expect(screen.getByText(/The first source with a chapter is used/)).toHaveTextContent(
      "Sources 2 and 3 are equal now, so among them the newest upload is used: move one to decide.",
    );
    expect(screen.queryByText(/The first ones are equal/)).not.toBeInTheDocument();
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

  const THIRD = "0f0e0d0c-0b0a-4908-8706-050403020100";
  /** A third source, last in the order. */
  function third() {
    const rows = db().matching[ctx.work.id] ?? [];
    const row = structuredClone(ctx.bottom.row);
    row.source = { ...row.source, id: "example:third", name: "Third Source" };
    if (row.attached) Object.assign(row.attached, { id: THIRD, priority: 0 });
    setPriority(ctx.bottom.id, 5);
    rows.push(row);
    return THIRD;
  }
  const button = (name: string) => screen.getByRole("button", { name });
  /** Holds every write until released. */
  function held() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch(mockUrl("/works/{work_id}/series/{series_id}"), async () => {
        await gate;
      }),
    );
    return () => release();
  }

  it("doesn't pull the keyboard back to a button that did nothing", async () => {
    await sourcesTab();
    await list();
    button(`Move ${ctx.top.name} up`).focus();
    await userEvent.keyboard("{Enter}");
    const elsewhere = button(`Move ${ctx.bottom.name} down`);
    elsewhere.focus();
    setPriority(ctx.bottom.id, 50);
    act(() => emit("work.updated", { work_id: ctx.work.id }));
    await waitFor(async () => expect(await names()).toEqual(["bottom", "top"]));
    expect(elsewhere).toHaveFocus();
  });

  it("keeps the keyboard where it went while a move was being saved", async () => {
    const release = held();
    await sourcesTab();
    await list();
    button(`Move ${ctx.bottom.name} up`).focus();
    await userEvent.keyboard("{Enter}{Enter}");
    const elsewhere = button(`Move ${ctx.top.name} up`);
    elsewhere.focus();
    release();
    await screen.findByText(`${ctx.bottom.name} is now 1 of 2. Saved.`);
    expect(elsewhere).toHaveFocus();
  });

  it("counts a second press made while the first is being saved, and undoes both", async () => {
    const id = third();
    const release = held();
    await sourcesTab();
    await list();
    button("Move Third Source up").focus();
    await userEvent.keyboard("{Enter}{Enter}");
    release();
    await screen.findByText("Third Source is now 1 of 3. Saved.");
    expect(priority(id)).toBeGreaterThan(priority(ctx.top.id) as number);
    await userEvent.click(button("Undo"));
    await screen.findByText("The order is as it was before.");
    expect([priority(ctx.top.id), priority(ctx.bottom.id), priority(id)]).toEqual([10, 5, 0]);
  });

  it("names the place in the order as saved, after a change made elsewhere", async () => {
    const id = third();
    await sourcesTab();
    await list();
    setPriority(id, 20);
    await userEvent.click(button(`Move ${ctx.bottom.name} up`));
    await screen.findByText(`${ctx.bottom.name} is now 2 of 3. Saved.`);
  });

  it("claims nothing when the order can't be read after a failed save, and reads it again", async () => {
    await sourcesTab();
    await list();
    let online = false;
    server.use(
      http.patch(mockUrl("/works/{work_id}/series/{series_id}"), () => HttpResponse.error(), { once: true }),
      http.get(mockUrl("/works/{work_id}"), () => (online ? undefined : HttpResponse.error())),
    );
    // The save's own read of the order goes through; reading it again for the page doesn't.
    server.use(http.get(mockUrl("/works/{work_id}"), () => undefined, { once: true }));
    await userEvent.click(button(`Move ${ctx.bottom.name} up`));
    await screen.findByText(/isn't known which order the server has/, {}, { timeout: 10_000 });
    expect(screen.queryByText(/put back|as the server has it now|Saved\./)).not.toBeInTheDocument();
    online = true;
    await userEvent.click(button("Read the order again"));
    await screen.findByText("This is the order the server has now.");
  }, 20_000);

  it("reports a failed save after the page was left", async () => {
    setPriority(ctx.top.id, -5);
    setPriority(ctx.bottom.id, -5);
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch(mockUrl("/works/{work_id}/series/{series_id}"), async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          return undefined;
        }
        return problem(500, "internal", "Broken");
      }),
    );
    const app = await sourcesTab();
    await list();
    const shown = (await names())[1] === "top" ? ctx.top : ctx.bottom;
    await userEvent.click(button(`Move ${shown.name} up`));
    await waitFor(() => expect(calls).toBe(1));
    await act(async () => app.router.history.push("/library"));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Source order" })).not.toBeInTheDocument());
    release();
    await screen.findByText(/The order wasn't saved/);
  });

  it("claims no earlier move was saved when none was", async () => {
    third();
    await sourcesTab();
    await list();
    let reads = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch(mockUrl("/works/{work_id}/series/{series_id}"), () => HttpResponse.error()),
      // Only reading the order again after the first failure fails, once a second move waits.
      http.get(mockUrl("/works/{work_id}"), async () => {
        reads += 1;
        if (reads !== 2) return undefined;
        await gate;
        return HttpResponse.error();
      }),
    );
    await userEvent.click(button("Move Third Source up"));
    await waitFor(() => expect(reads).toBe(2));
    await userEvent.click(button("Use Third Source first"));
    release();
    await screen.findByText(/The order wasn't saved/);
    expect(screen.queryByText(/moves before it|later move/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Read the order again" })).not.toBeInTheDocument();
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
