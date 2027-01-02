// SPDX-License-Identifier: GPL-3.0-or-later

// A downloaded chapter's file can be replaced by one with as many pages: the copy and the page
// count stay, only the page addresses say so. The long strip has to follow them, but not when a
// chapter read from its source is downloaded for the first time.
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chapterPagesOptions } from "@/features/reader/strip-viewer";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";

/** Every page image the app loaded, in order. */
let loaded: string[] = [];

/** An image that arrives at once, as jsdom loads none. */
class LoadingImage {
  decoding = "";
  naturalWidth = 800;
  naturalHeight = 1150;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(url: string) {
    loaded.push(url);
    queueMicrotask(() => this.onload?.());
  }
  removeAttribute() {}
}

function seed() {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  for (const source of db().sources) source.health = { status: "ok" };
  addToLibrary(user, "ent_1000");
  tickMatching(db());
  const work = db().works.find((w) => w.entry_id === "ent_1000");
  if (!work) throw new Error("no work");
  db().readerSettings[user.id] = { global: { mode: "webtoon" } };
  const [first, second] = unifiedChapters(db(), work.id, user.id).map((c) => c.chapter);
  if (!first || !second) throw new Error("need two chapters");
  db().downloaded.push(first.id, second.id);
  return { work, first, second };
}

let ctx: ReturnType<typeof seed>;
beforeEach(() => {
  ctx = seed();
  loaded = [];
  vi.stubGlobal("Image", LoadingImage);
});
afterEach(() => vi.unstubAllGlobals());

const replaceFile = (chapterId: string, fileId: string) => {
  db().fileIds = { ...db().fileIds, [chapterId]: fileId };
};
const address = (chapterId: string, page: number, fileId: string) =>
  expect.stringMatching(new RegExp(`/chapters/${chapterId}/pages/${page}\\?file=${fileId}$`));
const fromSource = (chapterId: string, page: number) =>
  expect.stringMatching(new RegExp(`/chapters/${chapterId}/pages/${page}\\?copy=`));
const firstPage = () => screen.getByRole("img", { name: "Page 1" }).getAttribute("src");

describe("a long strip whose chapter's file was replaced", () => {
  it("shows the new pages as soon as the chapter is opened again", async () => {
    const { first } = ctx;
    const { router } = await renderApp(`/read/${first.id}`);
    await waitFor(() => expect(firstPage()).toEqual(address(first.id, 0, first.id)));
    await act(async () => router.history.push("/"));
    await waitFor(() => expect(screen.queryByTestId("strip-viewer")).not.toBeInTheDocument());
    // Replaced without this tab hearing of it: the kept list shows first, then the new one.
    replaceFile(first.id, "replaced");
    await act(async () => router.history.push(`/read/${first.id}`));
    await waitFor(() => expect(firstPage()).toEqual(address(first.id, 0, "replaced")));
    expect(loaded).toContainEqual(address(first.id, 0, "replaced"));
  });

  it.each(["opened", "loaded below"])("takes the new pages of the chapter %s", async (which) => {
    const { work, first, second } = ctx;
    const { queryClient } = await renderApp(`/read/${first.id}?page=last`);
    await waitFor(() => expect(loaded).toContainEqual(address(second.id, 0, second.id)));
    const { id } = which === "opened" ? first : second;
    // The page on screen: the opened chapter's last, or the first of the one below it.
    const list = queryClient.getQueryData<{ pages: unknown[] }>(chapterPagesOptions(first.id).queryKey);
    const page = which === "opened" ? (list?.pages.length ?? 0) - 1 : 0;
    replaceFile(id, "replaced");
    // All the server says of a replaced file.
    act(() => emit("chapter.downloaded", { work_id: work.id, chapter_id: id }));
    await waitFor(() => expect(loaded).toContainEqual(address(id, page, "replaced")));
  });

  it("asks again for a chapter below whose file was replaced after it was left", async () => {
    const { work, first, second } = ctx;
    const { router } = await renderApp(`/read/${first.id}?page=last`);
    await waitFor(() => expect(loaded).toContainEqual(address(second.id, 0, second.id)));
    await act(async () => router.history.push("/"));
    await waitFor(() => expect(screen.queryByTestId("strip-viewer")).not.toBeInTheDocument());
    replaceFile(second.id, "replaced");
    act(() => emit("chapter.downloaded", { work_id: work.id, chapter_id: second.id }));
    loaded = [];
    await act(async () => router.history.push(`/read/${first.id}?page=last`));
    await waitFor(() => expect(loaded).toContainEqual(address(second.id, 0, "replaced")));
    expect(loaded).not.toContainEqual(address(second.id, 0, second.id));
  });

  it("loads nothing again when the lists come back with the same addresses", async () => {
    const { work, first, second } = ctx;
    const { queryClient } = await renderApp(`/read/${first.id}?page=last`);
    await waitFor(() => expect(loaded).toContainEqual(address(second.id, 0, second.id)));
    const strip = screen.getByTestId("strip-viewer");
    const lists = () => queryClient.getQueryCache().findAll({ queryKey: ["get", "/chapters/{chapter_id}/pages"] });
    const asked = () => lists().map((query) => query.state.dataUpdateCount);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const before = { asked: asked(), loaded: [...loaded] };
    act(() => emit("work.updated", { work_id: work.id }));
    await waitFor(() => expect(asked()).toEqual(before.asked.map((count) => count + 1)));
    expect(screen.getByTestId("strip-viewer")).toBe(strip);
    expect(loaded).toEqual(before.loaded);
  });
});

describe("a long strip whose chapter is downloaded for the first time", () => {
  it.each(["opened", "loaded below"])("keeps the pages of the chapter %s", async (which) => {
    const { work, first, second } = ctx;
    db().downloaded = [];
    const { queryClient } = await renderApp(`/read/${first.id}?page=last`);
    await waitFor(() => expect(loaded).toContainEqual(fromSource(second.id, 0)));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const strip = screen.getByTestId("strip-viewer");
    const before = [...loaded];
    const { id } = which === "opened" ? first : second;
    db().downloaded.push(id);
    act(() => emit("chapter.downloaded", { work_id: work.id, chapter_id: id }));
    // Anything that has the lists asked for again then brings the file's addresses.
    act(() => emit("work.updated", { work_id: work.id }));
    await waitFor(() =>
      expect(queryClient.getQueryData<{ origin: string }>(chapterPagesOptions(id).queryKey)?.origin).toBe("file"),
    );
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByTestId("strip-viewer")).toBe(strip);
    expect(loaded).toEqual(before);
  });
});
