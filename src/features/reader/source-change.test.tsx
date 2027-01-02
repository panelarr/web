// SPDX-License-Identifier: GPL-3.0-or-later

// Which source a chapter is read from can change: a pin, a priority, a source attached, detached
// or turned off, here or on another device. The mock gives each source's copies a page count of
// their own, so the page count says which copy is shown.
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db, resetDb } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";

function seed() {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  for (const source of db().sources) source.health = { status: "ok" };
  addToLibrary(user, "ent_1000"); // a manga: single page
  tickMatching(db());
  const work = db().works.find((w) => w.entry_id === "ent_1000");
  if (!work) throw new Error("no work");
  db().readerSettings[user.id] = { global: { transition: "none" } };
  // The second source's match is confirmed too, so chapters have two copies.
  for (const row of db().matching[work.id] ?? []) {
    const [found] = row.candidates;
    if (row.attached || !found) continue;
    row.attached = { ...found, state: "attached" };
    row.candidates = row.candidates.slice(1);
    row.status = "matched";
  }
  const rows = (db().matching[work.id] ?? []).filter((r) => r.attached);
  const list = () => unifiedChapters(db(), work.id, user.id);
  const chapters = list().filter((c) => c.variants.length > 1);
  const [first, second] = chapters;
  if (!first || !second) throw new Error("need two chapters with two copies");
  const chosen = first.chapter.chosen;
  const other = first.variants.find((v) => v.id !== chosen?.id);
  if (!chosen || !other) throw new Error("need two copies");
  const series = (sourceId: string) => rows.find((r) => r.source.id === sourceId)?.attached?.id ?? "";
  // The chosen source's copies have 12 pages, the other's 24.
  sessionStorage.setItem(
    "panelarr-mock-source-pages",
    JSON.stringify({ [chosen.source_id]: 12, [other.source_id]: 24 }),
  );
  return { user, work, first, second, chosen, other, series, list };
}

let ctx: ReturnType<typeof seed>;
beforeEach(() => {
  sessionStorage.clear();
  ctx = seed();
});

const pageText = () => screen.findByText(/^Page \d+ of \d+$/);
const shows = (text: string) =>
  waitFor(async () => expect(await pageText()).toHaveTextContent(text), { timeout: 5_000 });

/** Changes made straight in the mock's data: another device, announced or not. */
function pin(chapterId: string, variantId: string, announce = true) {
  db().pins[ctx.work.id] = { ...db().pins[ctx.work.id], [chapterId]: variantId };
  if (announce) emit("work.updated", { work_id: ctx.work.id });
}

type App = Awaited<ReturnType<typeof renderApp>>;
const open = ({ router }: App, path: string) => act(async () => router.history.push(path));
const chapterPath = () => `/read/${ctx.first.chapter.id}`;
const workPath = () => `/works/${ctx.work.id}?order=asc`;

/** Reads the chapter once, so its page list is cached, and goes to the series page. */
async function readThenLeave() {
  const app = await renderApp(chapterPath());
  await shows("of 12");
  await open(app, workPath());
  return app;
}

// The first app a test file renders also loads the code of every screen it opens, and that was
// counted against the time limit of whichever test ran first. Open the chapter and its series
// page once before the tests.
beforeAll(async () => {
  resetDb("ready");
  ctx = seed();
  await readThenLeave();
  await screen.findByRole("list", { name: "Chapters" });
  cleanup();
  localStorage.clear();
});

describe("a changed source is used at once", () => {
  it("in the reader and the chapter list, after pinning and unpinning a copy", async () => {
    const app = await readThenLeave();
    const list = await screen.findByRole("list", { name: "Chapters" });
    await userEvent.click(within(list).getAllByRole("button", { name: /copies of/ })[0] as HTMLElement);
    await userEvent.click(await screen.findByRole("button", { name: "Use this copy" }));
    expect(await screen.findByText("Chosen by hand")).toBeInTheDocument();
    await open(app, chapterPath());
    await shows("of 24");
    await open(app, workPath());
    const again = await screen.findByRole("list", { name: "Chapters" });
    await userEvent.click(within(again).getAllByRole("button", { name: /copies of/ })[0] as HTMLElement);
    await userEvent.click(await screen.findByRole("button", { name: "Unpin" }));
    await waitFor(() => expect(screen.queryByText("Chosen by hand")).not.toBeInTheDocument());
    await open(app, chapterPath());
    await shows("of 12");
  });

  it("after putting another source first", async () => {
    const app = await readThenLeave();
    await userEvent.click(await screen.findByRole("tab", { name: "Sources" }));
    await userEvent.click(await screen.findByRole("button", { name: `Use ${ctx.other.source_name} first` }));
    await waitFor(() =>
      expect(ctx.list().find((c) => c.chapter.id === ctx.first.chapter.id)?.chapter.chosen?.id).toBe(ctx.other.id),
    );
    await screen.findByRole("button", { name: "Undo" });
    await open(app, chapterPath());
    await shows("of 24");
  });

  it("after detaching the chosen source, and attaching it again", async () => {
    const app = await readThenLeave();
    await userEvent.click(await screen.findByRole("tab", { name: "Sources" }));
    const card = async () =>
      (await screen.findByText(ctx.chosen.source_name, { selector: "span" })).closest("li") as HTMLElement;
    await userEvent.click(within(await card()).getByRole("button", { name: "Detach" }));
    await within(await card()).findByText("1 rejected series");
    await open(app, chapterPath());
    await shows("of 24");
    await open(app, workPath());
    await userEvent.click(await screen.findByRole("tab", { name: "Sources" }));
    await userEvent.click(within(await card()).getByRole("button", { name: "Attach anyway" }));
    await within(await card()).findByRole("button", { name: "Detach" });
    await open(app, chapterPath());
    await shows("of 12");
  });

  it("after turning a source off", async () => {
    const app = await readThenLeave();
    await open(app, "/admin/sources");
    const toggle = await screen.findByRole("switch", { name: new RegExp(ctx.chosen.source_name) });
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    await open(app, chapterPath());
    await shows("of 24");
  });

  it("when another device changes it, in an open reader, at the same place", async () => {
    await renderApp(`${chapterPath()}?page=5`);
    await shows("Page 6 of 12");
    pin(ctx.first.chapter.id, ctx.other.id);
    // Halfway stays halfway in a copy of twice the pages.
    await shows("Page 11 of 24");
    const image = screen.getByRole("img", { name: "Page 11" });
    expect(image.getAttribute("src")).toContain(`variant_id=${ctx.other.id}`);
    delete db().pins[ctx.work.id];
    emit("work.updated", { work_id: ctx.work.id });
    await shows("Page 6 of 12");
  });

  it("when another device changes it while the next chapter is already loaded ahead", async () => {
    const app = await renderApp(`${chapterPath()}?page=last`);
    await shows("Page 12 of 12");
    await waitFor(() =>
      expect(
        app.queryClient.getQueryCache().findAll({ queryKey: ["get", "/chapters/{chapter_id}/pages"] }),
      ).toHaveLength(2),
    );
    await waitFor(() => expect(app.queryClient.isFetching()).toBe(0));
    const next = ctx.list().find((c) => c.chapter.number === (ctx.first.chapter.number ?? 0) + 1);
    const copy = next?.variants.find((v) => v.source_id === ctx.other.source_id);
    if (!next || !copy) throw new Error("no next chapter");
    pin(next.chapter.id, copy.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await userEvent.keyboard("]");
    await shows("of 24");
  });

  it("when nothing announced it: the chapter is asked for again as it opens", async () => {
    const app = await readThenLeave();
    pin(ctx.first.chapter.id, ctx.other.id, false);
    await open(app, chapterPath());
    await shows("of 24");
  });

  it("resumes at the same place in a copy of another length", async () => {
    db().progress[ctx.user.id] = {
      [ctx.first.chapter.id]: {
        chapter_id: ctx.first.chapter.id,
        page: 5,
        pages: 12,
        completed: false,
        updated_at: new Date().toISOString(),
      },
    };
    pin(ctx.first.chapter.id, ctx.other.id, false);
    await renderApp(chapterPath());
    await shows("Page 11 of 24");
  });

  it("shows another device's order in the sources list", async () => {
    await renderApp(`${workPath()}&tab=sources`);
    const rows = async () => within(await screen.findByRole("list", { name: "Source order" })).getAllByRole("listitem");
    expect((await rows())[0]).toHaveTextContent(ctx.chosen.source_name);
    const series = db().matching[ctx.work.id]?.find((r) => r.source.id === ctx.other.source_id)?.attached;
    if (!series) throw new Error("not attached");
    series.priority = 7;
    emit("work.updated", { work_id: ctx.work.id });
    await waitFor(async () => expect((await rows())[0]).toHaveTextContent(ctx.other.source_name));
  });
});
