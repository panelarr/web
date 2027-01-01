// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { startPage } from "./reader-screen";

function seed(entryId: string) {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  for (const source of db().sources) source.health = { status: "ok" };
  addToLibrary(user, entryId);
  tickMatching(db());
  const work = db().works.find((w) => w.entry_id === entryId);
  const chapters = unifiedChapters(db(), work?.id ?? "", user.id).map((c) => c.chapter);
  return { user, work, chapters };
}

let ctx: ReturnType<typeof seed>;
beforeEach(() => {
  ctx = seed("ent_1000"); // a manga: single page, right to left
  // No slide animations in jsdom (it never ends a CSS transition).
  db().readerSettings[ctx.user.id] = { global: { transition: "none" } };
});

const pageText = () => screen.getByText(/^Page \d+ of \d+$|^End of the chapter$|^Start of the chapter$/);

describe("the reader", () => {
  it("opens a manga page by page, right to left, with the bars showing", async () => {
    const first = ctx.chapters[0];
    await renderApp(`/read/${first?.id}`);
    expect(await screen.findByText("The Lantern Keeper")).toBeInTheDocument();
    expect(screen.getByTestId("paged-viewer")).toBeInTheDocument();
    expect(pageText()).toHaveTextContent("Page 1 of 11");
    expect(screen.getByRole("slider", { name: "Page" })).toHaveAttribute("dir", "rtl");
  });

  it("turns pages with the keyboard, following the reading direction, and saves progress", async () => {
    const first = ctx.chapters[0];
    await renderApp(`/read/${first?.id}`);
    await screen.findByText("The Lantern Keeper");
    await userEvent.keyboard("{ArrowLeft}");
    expect(pageText()).toHaveTextContent("Page 2 of 11");
    await waitFor(() => expect(db().progress[ctx.user.id]?.[first?.id ?? ""]?.page).toBe(1));
    await userEvent.keyboard("{ArrowRight}");
    expect(pageText()).toHaveTextContent("Page 1 of 11");
  });

  it("bookmarks the chapter from the top bar", async () => {
    const first = ctx.chapters[0];
    await renderApp(`/read/${first?.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Bookmark this chapter" }));
    expect(screen.getByRole("button", { name: "Remove the bookmark" })).toHaveAttribute("aria-pressed", "true");
    const user = db().users[0]?.id ?? "";
    await waitFor(() => expect(db().bookmarks[user]?.[ctx.work?.id ?? ""]).toEqual([first?.id]));
  });

  it("switches the layout for the series, jumps to a chapter, keeps the screen on", async () => {
    const { router } = await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Layout: Single page (switch)" }));
    expect(await screen.findByRole("button", { name: "Layout: Double page (switch)" })).toBeInTheDocument();
    await waitFor(() =>
      expect(db().readerSettings[ctx.user.id]?.[`work:${ctx.work?.id}`]).toMatchObject({ mode: "double" }),
    );

    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const keep = await screen.findByRole("menuitemcheckbox", { name: "Keep the screen on" });
    expect(keep).toHaveAttribute("aria-checked", "true"); // on by default
    await userEvent.click(keep);
    await waitFor(() =>
      expect(db().readerSettings[ctx.user.id]?.[`work:${ctx.work?.id}`]).toMatchObject({ keepAwake: false }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Chapters" }));
    const list = await screen.findByRole("list", { name: "Chapters" });
    expect(within(list).getByRole("button", { current: true })).toHaveTextContent(/Chapter 1\b/);
    const third = ctx.chapters[2];
    await userEvent.click(within(list).getByRole("button", { name: new RegExp(`Chapter ${third?.number}\\b`) }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${third?.id}`));
  });

  it("fetches the chapter's pages once while reading, whatever events arrive", async () => {
    const lists: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (request.method === "GET" && new URL(request.url).pathname.endsWith("/pages")) lists.push(request.url);
    });
    const first = ctx.chapters[0];
    await renderApp(`/read/${first?.id}`);
    await screen.findByText(/^Page 1 of/);
    // Turning pages saves progress, which comes back as progress.synced; downloads finish too.
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}");
    emit("progress.synced", { work_id: ctx.work?.id ?? "", chapter_id: first?.id ?? "", page: 2 });
    emit("chapter.downloaded", { work_id: ctx.work?.id ?? "", chapter_id: first?.id ?? "" });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(lists.filter((url) => url.includes(first?.id ?? ""))).toHaveLength(1);
  });

  it("resumes where the user left off", async () => {
    const first = ctx.chapters[0];
    db().progress[ctx.user.id] = {
      [first?.id ?? ""]: {
        chapter_id: first?.id ?? "",
        page: 6,
        pages: 11,
        completed: false,
        updated_at: new Date().toISOString(),
      },
    };
    await renderApp(`/read/${first?.id}`);
    await screen.findByText("The Lantern Keeper");
    expect(pageText()).toHaveTextContent("Page 7 of 11");
  });

  it("ends a chapter by marking it read and offering the next one", async () => {
    const [first, second] = ctx.chapters;
    const { router } = await renderApp(`/read/${first?.id}?page=last`);
    await screen.findByText("The Lantern Keeper");
    expect(pageText()).toHaveTextContent("Page 11 of 11");
    await userEvent.keyboard(" ");
    expect(await screen.findByText("Finished")).toBeInTheDocument();
    await waitFor(() => expect(db().progress[ctx.user.id]?.[first?.id ?? ""]?.completed).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: "Read the next chapter" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${second?.id}`));
    expect((await screen.findAllByText(/Vol\. 1 · Chapter 2/)).length).toBeGreaterThan(0);
  });

  it("presses the focused button on Enter", async () => {
    const [first, second] = ctx.chapters;
    const { router } = await renderApp(`/read/${first?.id}?page=last`);
    await screen.findByText("The Lantern Keeper");
    await userEvent.keyboard(" ");
    (await screen.findByRole("button", { name: "Read the next chapter" })).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${second?.id}`));
  });

  /** The bars, shown or not. */
  const bars = () => screen.getByRole("button", { name: "More", hidden: true }).closest("[data-bars]");

  it.each(["single", "double", "vertical", "webtoon", "horizontal"] as const)(
    "brings the hidden bars back on Enter, pressing none of their buttons (%s)",
    async (mode) => {
      db().readerSettings[ctx.user.id] = { [`work:${ctx.work?.id}`]: { mode } };
      await renderApp(`/read/${ctx.chapters[0]?.id}`);
      for (const [name, key] of [
        ["Bookmark this chapter", "{Enter}"],
        [/^Layout/, "{Enter}"],
        ["More", "{Enter}"],
        ["More", " "],
      ] as const) {
        const button = await screen.findByRole("button", { name });
        act(() => button.focus());
        await userEvent.keyboard("m");
        expect(bars()).toHaveAttribute("data-bars", "hidden");
        const label = button.getAttribute("aria-label");
        await userEvent.keyboard(key);
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(button).toHaveAttribute("aria-label", label);
        // Space reads on, as anywhere else; Enter shows the bars.
        if (key === " ") await userEvent.keyboard("m");
        expect(bars()).toHaveAttribute("data-bars", "shown");
      }
    },
  );

  it.each(["{Enter}", " ", "{ArrowDown}"])("opens the More menu with %j, doing nothing else", async (key) => {
    await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await screen.findByText("The Lantern Keeper");
    act(() => screen.getByRole("button", { name: "More" }).focus());
    await userEvent.keyboard(key);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(pageText()).toHaveTextContent("Page 1 of 11");
    expect(bars()).toHaveAttribute("data-bars", "shown");
  });

  it("leaves the keys of the open More menu to it", async () => {
    await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await screen.findByText("The Lantern Keeper");
    act(() => screen.getByRole("button", { name: "More" }).focus());
    await userEvent.keyboard("{Enter}");
    const awake = await screen.findByRole("menuitemcheckbox", { name: "Keep the screen on" });
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
    expect(pageText()).toHaveTextContent("Page 1 of 11");
    const was = awake.getAttribute("aria-checked");
    act(() => awake.focus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(bars()).toHaveAttribute("data-bars", "shown");
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Keep the screen on" })).not.toHaveAttribute(
      "aria-checked",
      was,
    );
  });

  it("goes back into the previous chapter at its last page", async () => {
    const [first, second] = ctx.chapters;
    const { router } = await renderApp(`/read/${second?.id}`);
    await screen.findByText("The Lantern Keeper");
    await userEvent.keyboard("[[");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${first?.id}`));
    await waitFor(() => expect(pageText()).toHaveTextContent("Page 11 of 11"));
    // Asked for once: in the address, Back and Forward would open the last page again.
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await waitFor(() => expect(pageText()).toHaveTextContent("Page 9 of 11"));
    await act(async () => router.history.push("/"));
    await waitFor(() => expect(screen.queryByRole("application")).not.toBeInTheDocument());
    await act(async () => router.history.back());
    await screen.findByRole("application");
    await waitFor(() => expect(pageText()).toHaveTextContent("Page 9 of 11"));
  });

  describe("changed elsewhere while it was open here", () => {
    const readToThree = async () => {
      const id = ctx.chapters[0]?.id ?? "";
      const app = await renderApp(`/read/${id}`);
      await screen.findByText(/^Page 1 of/);
      await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
      await waitFor(() => expect(db().progress[ctx.user.id]?.[id]?.page).toBe(2), { timeout: 5_000 });
      return { ...app, id, mine: db().progress[ctx.user.id] as Record<string, unknown> };
    };
    const reopen = async ({ router }: Awaited<ReturnType<typeof readToThree>>) => {
      await act(async () => router.history.push("/"));
      await waitFor(() => expect(screen.queryByRole("application")).not.toBeInTheDocument());
      await act(async () => router.history.back());
      await screen.findByRole("application");
    };

    it("opens at a later save's page, and goes on from there", async () => {
      const app = await readToThree();
      const at = new Date(Date.now() + 1000).toISOString();
      app.mine[app.id] = { chapter_id: app.id, page: 7, pages: 11, completed: false, updated_at: at };
      emit("progress.synced", { work_id: ctx.work?.id ?? "", chapter_id: app.id, page: 7, completed: false });
      await reopen(app);
      await waitFor(() => expect(pageText()).toHaveTextContent("Page 8 of 11"));
      expect(app.mine[app.id]).toMatchObject({ page: 7 });
      await userEvent.keyboard("{ArrowLeft}");
      await waitFor(() => expect(app.mine[app.id]).toMatchObject({ page: 8 }));
    });

    it("opens at the start once marked unread, which no event tells", async () => {
      const app = await readToThree();
      delete app.mine[app.id];
      await reopen(app);
      await waitFor(() => expect(pageText()).toHaveTextContent("Page 1 of 11"));
      expect(app.mine[app.id]).toBeUndefined();
    });
  });

  it("saves a setting for the series, saying where each comes from", async () => {
    await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Reader settings" }));
    const sheet = await screen.findByRole("dialog", { name: "Reader settings" });
    expect(within(sheet).getByRole("radio", { name: "This series" })).toBeChecked();
    await userEvent.selectOptions(within(sheet).getByLabelText(/^Direction/), "ltr");
    await waitFor(() =>
      expect(db().readerSettings[ctx.user.id]?.[`work:${ctx.work?.id}`]).toEqual({ direction: "ltr" }),
    );
    // Set here: marked, with its own reset.
    expect(within(sheet).getByText(/\(set for this series\)/)).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Reset Direction" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Page", hidden: true })).toHaveAttribute("dir", "ltr");

    // For the whole source instead.
    await userEvent.click(within(sheet).getByRole("radio", { name: "Example Source" }));
    await userEvent.selectOptions(within(sheet).getByLabelText(/^Fit/), "width");
    await waitFor(() => expect(db().readerSettings[ctx.user.id]?.["source:example:1001"]).toEqual({ fit: "width" }));
    // The series' direction now shows as inherited.
    expect(within(sheet).getByText("from this series")).toBeInTheDocument();
    // One setting back to the broader ones.
    await userEvent.click(within(sheet).getByRole("button", { name: "Reset Fit" }));
    await waitFor(() => expect(db().readerSettings[ctx.user.id]?.["source:example:1001"]).toBeUndefined());

    await userEvent.click(within(sheet).getByRole("tab", { name: "General" }));
    await userEvent.click(within(sheet).getByRole("button", { name: "Reset this series" }));
    await waitFor(() => expect(db().readerSettings[ctx.user.id]?.[`work:${ctx.work?.id}`]).toBeUndefined());
  });

  it("reads a manhwa as a webtoon strip by default", async () => {
    const manhwa = seed("ent_1001");
    await renderApp(`/read/${manhwa.chapters[0]?.id}`);
    expect(await screen.findByTestId("strip-viewer")).toBeInTheDocument();
  });

  it("explains a chapter no source has", async () => {
    await renderApp("/read/00000000-0000-4000-8000-000000000000");
    expect(await screen.findByText("The chapter didn't open")).toBeInTheDocument();
  });

  it("says at once why a source failed, and leads back to the series", async () => {
    const chapter = ctx.chapters[0]?.id ?? "";
    let asked = 0;
    server.use(
      http.get(mockUrl("/chapters/{chapter_id}/pages"), () => {
        asked++;
        return problem(502, "source_failed", "The source failed", "The site answered 503.");
      }),
    );
    // Opened from the series page, which listed the chapter.
    const { router } = await renderApp(`/works/${ctx.work?.id}`);
    await screen.findAllByText(/Chapter/);
    await router.navigate({ to: "/read/$chapterId", params: { chapterId: chapter } });
    expect(await screen.findByText("The site answered 503.")).toBeInTheDocument();
    // Not retried: the same answer would only keep the reader waiting (IN-0068).
    expect(asked).toBe(1);
    await userEvent.click(screen.getByRole("link", { name: "Back to the series" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${ctx.work?.id}`));
  });

  it("leads back to the series the server names, even with nothing cached", async () => {
    server.use(
      http.get(mockUrl("/chapters/{chapter_id}/pages"), () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "The source failed",
            status: 502,
            code: "source_failed",
            detail: "The site answered 503.",
            work_id: ctx.work?.id,
            work_title: "Moonlit Bakery",
            chapter_label: "Chapter 1",
          },
          { status: 502, headers: { "Content-Type": "application/problem+json" } },
        ),
      ),
    );
    const { router } = await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await userEvent.click(await screen.findByRole("link", { name: "Back to the series" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${ctx.work?.id}`));
  });

  it("says when opening takes long, with the way back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      server.use(http.get(mockUrl("/chapters/{chapter_id}/pages"), () => new Promise<never>(() => {})));
      await renderApp(`/read/${ctx.chapters[0]?.id}`);
      expect(await screen.findByText("Opening the chapter…")).toBeInTheDocument();
      expect(screen.queryByText(/Still waiting for the source/)).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_500);
      });
      expect(screen.getByText(/Still waiting for the source/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Library" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("leaving the reader", () => {
  const workPath = () => `/works/${ctx.work?.id}`;
  const openFromSeries = async () => {
    const { router } = await renderApp("/");
    await router.navigate({ to: "/works/$workId", params: { workId: ctx.work?.id ?? "" } });
    await userEvent.click(await screen.findByRole("link", { name: /^(Start reading|Continue): / }));
    await screen.findByText("The Lantern Keeper");
    return router;
  };
  const back = async () => {
    const [button] = screen.getAllByRole("button", { name: "Back" });
    await userEvent.click(button as HTMLElement);
  };

  it("goes back to the series page it came from, so Back from there leads where that was opened from", async () => {
    const router = await openFromSeries();
    await userEvent.click(screen.getByRole("link", { name: "Close the reader" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(workPath()));
    await back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("does the same on Escape, once the bars are hidden", async () => {
    const router = await openFromSeries();
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(router.state.location.pathname).toBe(workPath()));
    await back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("keeps the way back across chapters read in the reader", async () => {
    const router = await openFromSeries();
    await userEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${ctx.chapters[1]?.id}`));
    await userEvent.click(screen.getByRole("link", { name: "Close the reader" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(workPath()));
    await back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("opened directly, puts the series page in its place, whose Back leads to the library", async () => {
    const { router } = await renderApp(`/read/${ctx.chapters[0]?.id}`);
    await userEvent.click(await screen.findByRole("link", { name: "Close the reader" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(workPath()));
    expect(router.history.canGoBack()).toBe(false);
    await back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });
});

describe("startPage", () => {
  const data = (progress?: { page: number; pages?: number; completed: boolean }) =>
    ({
      pages: Array.from({ length: 10 }, (_, i) => ({ index: i, url: "" })),
      ...(progress ? { progress: { chapter_id: "c", updated_at: "", ...progress } } : {}),
    }) as unknown as Parameters<typeof startPage>[0];

  it("opens where asked, else where left off, else at the start", () => {
    expect(startPage(data(), 3)).toBe(3);
    expect(startPage(data(), 99)).toBe(9);
    expect(startPage(data(), "last")).toBe(9);
    expect(startPage(data({ page: 4, completed: false }), undefined)).toBe(4);
    expect(startPage(data({ page: 9, completed: true }), undefined)).toBe(0);
    expect(startPage(data({ page: 9, pages: 10, completed: true }), undefined)).toBe(0);
    // Read again, and left in the middle.
    expect(startPage(data({ page: 4, pages: 10, completed: true }), undefined)).toBe(4);
  });
});
