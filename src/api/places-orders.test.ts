// SPDX-License-Identifier: GPL-3.0-or-later

// Random orders of reading, saving and asking, with answers that come late or never. Only this device
// reads, and the server takes each save before its answer is due: whatever the order, both must end
// at the page read last.
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";
import { PAGE_LIST } from "./page-lists";
import { askPlaces, lastPlace, notePlace, savePlace } from "./places";
import { createQueryClient } from "./query-client";
import type { components } from "./schema.gen";

type ChapterPages = components["schemas"]["ChapterPages"];

const W = "0d5f6a7e-0000-4000-8000-000000000001";
const C = "0d5f6a7e-0000-4000-8000-000000000002";
const list = { work_id: W, chapter: { id: C }, pages: Array(100).fill({}) } as unknown as ChapterPages;

/** The same numbers for the same seed. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve));

/** One order of events; says where the server and the tab ended, and the page read last. */
async function run(seed: number) {
  const next = random(seed);
  const client = createQueryClient();
  client.setQueryData(["get", PAGE_LIST, { params: { path: { chapter_id: C } } }], list);
  let stored: { page: number; at: number } | undefined;
  const progress = () =>
    stored && { chapter_id: C, page: stored.page, pages: 100, completed: false, updated_at: iso(stored.at) };
  const iso = (at: number) => new Date(at).toISOString();
  const take = (page: number) => {
    stored = { page, at: Math.max(Date.now(), (stored?.at ?? 0) + 1) };
  };
  /** Saves on their way. */
  const held: { page: number; taken: boolean; end: (lost: boolean) => void }[] = [];
  vi.spyOn(api, "PUT").mockImplementation(
    ((_: string, { body }: { body: { page: number } }) =>
      new Promise((resolve, reject) => {
        const save = {
          page: body.page,
          taken: false,
          end: (lost: boolean) => {
            if (!save.taken) take(save.page);
            if (lost) reject(new Error("lost"));
            else resolve({ data: { ...progress(), page: save.page } });
          },
        };
        held.push(save);
      })) as never,
  );
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    Promise.resolve({
      response: new Response(null, { headers: { date: new Date().toUTCString() } }),
      data:
        path === "/me"
          ? { user: { id: "" } }
          : path === "/works/{work_id}/chapters/{chapter_id}"
            ? { chapter: { id: C } }
            : { chapters: progress() ? [progress()] : [] },
    })) as never);

  let page = 0;
  for (let step = 0; step < 14; step++) {
    const what = next(6);
    if (what < 2) {
      notePlace(client, list, ++page);
      void savePlace(client, C);
    } else if (what === 2) void askPlaces(client, W);
    else if (what === 3) {
      const save = held[next(held.length || 1)];
      if (save && !save.taken) {
        take(save.page);
        save.taken = true;
      }
    } else held.splice(next(held.length || 1), 1)[0]?.end(what === 5);
    await tick();
  }
  // Everything gets through now.
  for (let round = 0; round < 6; round++) {
    held.splice(0, 1)[0]?.end(false);
    await tick();
    void askPlaces(client, W);
    await tick();
  }
  return { read: page, server: stored?.page ?? 0, tab: lastPlace(client, C)?.page ?? 0 };
}

describe("in any order of answers", () => {
  afterEach(() => vi.restoreAllMocks());

  it("the server and the tab end at the page read last", async () => {
    const wrong: string[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const end = await run(seed);
      if (end.server !== end.read || end.tab !== end.read) wrong.push(`${seed}: ${JSON.stringify(end)}`);
      vi.restoreAllMocks();
    }
    expect(wrong).toEqual([]);
  }, 120_000);
});
