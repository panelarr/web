// SPDX-License-Identifier: GPL-3.0-or-later

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { PAGE_LIST } from "./page-lists";
import { forgetPlaces, lastPlace, notePlace, storedPlace, syncedPlace } from "./places";
import type { components } from "./schema.gen";

type ChapterPages = components["schemas"]["ChapterPages"];
type Progress = components["schemas"]["ChapterProgress"];

const list = { work_id: "w", chapter: { id: "c" } } as ChapterPages;
const progress = (page: number, at: string, completed = false): Progress => ({
  chapter_id: "c",
  page,
  pages: 16,
  completed,
  updated_at: at,
});
const listed = progress(2, "2026-01-01T10:00:00Z");
const key = ["get", PAGE_LIST, { params: { path: { chapter_id: "c" } } }];

function setUp() {
  const client = new QueryClient();
  client.setQueryData(key, list);
  return client;
}
const at = (client: QueryClient, said = listed) => lastPlace(client, "c", said)?.page;
const unlisted = (client: QueryClient) => lastPlace(client, "c", undefined)?.page;

describe("the last place read", () => {
  it("is the one read here, over a page list asked for before it", () => {
    const client = setUp();
    expect(at(client)).toBe(2);
    notePlace(client, list, { page: 10, pages: 16 });
    expect(at(client)).toBe(10);
    // Turning back is a place too.
    notePlace(client, list, { page: 4, pages: 16 });
    expect(at(client)).toBe(4);
  });

  it("is the server's when that was read later", () => {
    const client = setUp();
    notePlace(client, list, { page: 10, pages: 16 });
    storedPlace(client, progress(10, "2026-01-01T11:00:00Z"));
    expect(at(client)).toBe(10);
    expect(at(client, progress(13, "2026-01-01T12:00:00Z"))).toBe(13);
  });

  it("keeps a read chapter read, and marks it read at the last page", () => {
    const client = setUp();
    notePlace(client, list, { page: 15, pages: 16 });
    notePlace(client, list, { page: 3, pages: 16 });
    expect(lastPlace(client, "c", listed)?.completed).toBe(true);
  });

  it("isn't replaced by the answer to an earlier save", () => {
    const client = setUp();
    notePlace(client, list, { page: 10, pages: 16 });
    storedPlace(client, progress(6, "2030-01-01T00:00:00Z"));
    expect(at(client)).toBe(10);
  });

  it("is over once the chapter is marked, and the list is asked for again", () => {
    for (const marked of [{ chapterIds: ["c"] }, { workId: "w" }]) {
      const client = setUp();
      notePlace(client, list, { page: 10, pages: 16 });
      forgetPlaces(client, marked);
      expect(unlisted(client)).toBeUndefined();
      expect(client.getQueryData(key)).toBeUndefined();
    }
  });

  it("stays through the event of its own save", () => {
    const client = setUp();
    notePlace(client, list, { page: 10, pages: 16 });
    syncedPlace(client, { work_id: "w", chapter_id: "c", page: 10, completed: false });
    expect(at(client)).toBe(10);
    expect(client.getQueryData(key)).toBeDefined();
  });

  it("gives way to a save from elsewhere once the server has it, but not before", () => {
    const client = setUp();
    const elsewhere = { work_id: "w", chapter_id: "c", page: 13, completed: false };
    notePlace(client, list, { page: 10, pages: 16 });
    syncedPlace(client, elsewhere);
    expect(at(client)).toBe(10);
    storedPlace(client, progress(10, "2026-01-01T11:00:00Z"));
    syncedPlace(client, elsewhere);
    expect(at(client)).toBe(2);
    expect(client.getQueryData(key)).toBeUndefined();
  });
});
