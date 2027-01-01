// SPDX-License-Identifier: GPL-3.0-or-later

import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { mockUrl } from "@/mocks/op";
import { server } from "@/test/server";
import { $api } from "./client";
import { PAGE_LIST } from "./page-lists";
import { askPlaces, lastPlace, markPlaces, notePlace, sendPlace, sendWaiting, syncedPlace } from "./places";
import { createQueryClient } from "./query-client";
import type { components } from "./schema.gen";

type ChapterPages = components["schemas"]["ChapterPages"];
type Progress = components["schemas"]["ChapterProgress"];

const W = "0d5f6a7e-0000-4000-8000-000000000001";
const C = "0d5f6a7e-0000-4000-8000-000000000002";
const HOUR = 3_600_000;

/** The server's word: its place in the chapter, by its own clock, and the pages saved there. */
let theirs: Progress | undefined;
let puts: number[];
let online: boolean;
let skew: number;

const place = (page: number, at: number, completed = false): Progress => ({
  chapter_id: C,
  page,
  pages: 16,
  completed,
  updated_at: new Date(at).toISOString(),
});
const list = (progress?: Progress) =>
  ({ work_id: W, chapter: { id: C }, pages: Array(16).fill({}), ...(progress ? { progress } : {}) }) as ChapterPages;

beforeEach(() => {
  theirs = undefined;
  puts = [];
  online = true;
  skew = 0;
  server.use(
    http.get(mockUrl("/works/{work_id}/progress"), () =>
      online ? HttpResponse.json({ chapters: theirs ? [theirs] : [] }) : HttpResponse.error(),
    ),
    http.put(mockUrl("/chapters/{chapter_id}/progress"), async ({ request }) => {
      if (!online) return HttpResponse.error();
      const { page } = (await request.json()) as { page: number };
      puts.push(page);
      theirs = place(page, Date.now() + skew);
      return HttpResponse.json(theirs);
    }),
  );
});

/** The app as opened by a user, with the chapter's page list kept from earlier. */
function open(progress?: Progress, user = "u1") {
  const client = createQueryClient();
  client.setQueryData($api.queryOptions("get", "/me").queryKey, { user: { id: user } } as never);
  if (progress !== undefined || user === "u1")
    client.setQueryData(["get", PAGE_LIST, { params: { path: { chapter_id: C } } }], list(progress));
  return client;
}
type Client = ReturnType<typeof open>;
const at = (client: Client) => lastPlace(client, C)?.page;
const read = async (client: Client, page: number) => {
  notePlace(client, list(), page);
  await sendPlace(client, C);
};
const elsewhere = (page: number) => ({ work_id: W, chapter_id: C, page, completed: false });

describe("the newest place wins", () => {
  it("the one read here, over a page list asked for before, also turning back", async () => {
    const client = open(place(2, Date.now() - HOUR));
    expect(at(client)).toBe(2);
    await read(client, 10);
    expect(at(client)).toBe(10);
    await read(client, 4);
    expect(at(client)).toBe(4);
    expect(puts).toEqual([10, 4]);
  });

  it("whichever way this device's clock is off", async () => {
    for (skew of [HOUR, -HOUR]) {
      const client = open(place(2, Date.now() + skew - 1000));
      await read(client, 10);
      notePlace(client, list(), 11);
      await askPlaces(client, W);
      expect(at(client)).toBe(11);
      await waitFor(() => expect(puts.at(-1)).toBe(11));
    }
  });

  it("read on while a save is on its way, that save's answer changes nothing", async () => {
    skew = HOUR;
    const client = open();
    notePlace(client, list(), 10);
    const sending = sendPlace(client, C);
    notePlace(client, list(), 11);
    await sending;
    // A page list asked for again brings what was just saved.
    client.setQueryData(["get", PAGE_LIST, { params: { path: { chapter_id: C } } }], list(theirs));
    expect(at(client)).toBe(11);
  });

  it("marks a chapter read at its last page, and keeps it read", () => {
    const client = open();
    notePlace(client, list(), 15);
    notePlace(client, list(), 3);
    expect(lastPlace(client, C)?.completed).toBe(true);
  });

  it("saves the same place once", async () => {
    const client = open();
    await read(client, 5);
    await read(client, 5);
    expect(puts).toEqual([5]);
  });
});

describe("news from elsewhere", () => {
  it("a later save there is taken at once, and nothing older is sent over it", async () => {
    const client = open(place(2, Date.now() - HOUR));
    await read(client, 5);
    syncedPlace(client, elsewhere(5)); // its own, coming back
    theirs = place(12, Date.now() + 10);
    syncedPlace(client, elsewhere(12));
    expect(at(client)).toBe(12);
    await sendPlace(client, C, true); // the reader closes
    await askPlaces(client, W);
    expect(lastPlace(client, C)).toMatchObject({ page: 12, pages: 16 });
    expect(puts).toEqual([5]);
  });

  it("the events of its own saves take nothing back, however late", async () => {
    const client = open();
    await read(client, 5);
    await read(client, 6);
    syncedPlace(client, elsewhere(5));
    expect(at(client)).toBe(6);
    syncedPlace(client, elsewhere(6));
    expect(at(client)).toBe(6);
  });

  it("a chapter marked unread there is at its start, though no event says so", async () => {
    const client = open(place(6, Date.now() - HOUR));
    await read(client, 9);
    theirs = undefined;
    await askPlaces(client, W);
    expect(lastPlace(client, C)).toMatchObject({ page: 0, completed: false });
    expect(puts).toEqual([9]);
  });

  it("a mark made here counts at once", async () => {
    const client = open(place(6, Date.now() - HOUR));
    await read(client, 9);
    markPlaces(client, W, [C], false);
    expect(lastPlace(client, C)).toMatchObject({ page: 0, completed: false });
    markPlaces(client, W, [C], true);
    expect(lastPlace(client, C)?.completed).toBe(true);
  });

  it("an answer that was on its way while the user read on is out of date", async () => {
    const client = open(place(2, Date.now() - HOUR));
    theirs = place(2, Date.now() - HOUR);
    const answer = askPlaces(client, W);
    await read(client, 8);
    await answer;
    expect(at(client)).toBe(8);
  });
});

describe("a place that couldn't be saved", () => {
  it("is where the chapter opens, and is saved once the connection is back", async () => {
    theirs = place(2, Date.now() - HOUR);
    const client = open(theirs);
    online = false;
    await read(client, 9);
    expect(at(client)).toBe(9);
    online = true;
    sendWaiting(client);
    await waitFor(() => expect(puts).toEqual([9]));
    await waitFor(() => expect(Object.keys(localStorage)).toEqual([]));
  });

  it("outlives the app, for the same user only", async () => {
    online = false;
    await read(open(), 9);
    online = true;
    const other = open(undefined, "u2");
    sendWaiting(other);
    expect(at(other)).toBeUndefined();
    const again = open();
    expect(at(again)).toBe(9);
    sendWaiting(again);
    await waitFor(() => expect(puts).toEqual([9]));
  });

  it("gives way to a chapter marked unread since, told by the event or asked on opening", async () => {
    for (const from of ["a save here", "an answer", "a page list"]) {
      for (const told of [true, false]) {
        localStorage.clear();
        online = true;
        theirs = place(4, Date.now() - HOUR);
        const before = open(from === "a page list" ? theirs : undefined);
        if (from === "a save here") await read(before, 5);
        if (from === "an answer") await askPlaces(before, W);
        puts = [];
        online = false;
        await read(before, 8);
        await read(before, 9);
        online = true;
        theirs = undefined;
        // The app may have been closed meanwhile.
        const client = told ? before : open();
        if (told) syncedPlace(client, { work_id: W });
        else await askPlaces(client, W);
        await waitFor(() => expect(lastPlace(client, C), from).toMatchObject({ page: 0, completed: false }));
        expect(puts, from).toEqual([]);
        expect(Object.keys(localStorage)).toEqual([]);
      }
    }
  });

  it("gives way to that also when the save before it was answered after reading on", async () => {
    const client = open();
    notePlace(client, list(), 8);
    const sending = sendPlace(client, C);
    notePlace(client, list(), 9);
    await sending;
    theirs = undefined;
    await askPlaces(client, W);
    expect(lastPlace(client, C)).toMatchObject({ page: 0, completed: false });
    expect(puts).toEqual([8]);
  });

  it("is sent when it was read after the chapter was marked unread", async () => {
    const client = open(place(6, Date.now() - HOUR));
    markPlaces(client, W, [C], false);
    online = false;
    await read(client, 3);
    online = true;
    await askPlaces(client, W);
    await waitFor(() => expect(puts).toEqual([3]));
    expect(at(client)).toBe(3);
  });

  it("gives way to a later one from another device", async () => {
    const client = open();
    online = false;
    await read(client, 9);
    online = true;
    theirs = place(13, Date.now() + 10);
    await askPlaces(client, W);
    expect(at(client)).toBe(13);
    expect(puts).toEqual([]);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("is sent by leaving, too", async () => {
    const client = open();
    online = false;
    await read(client, 9);
    online = true;
    await sendPlace(client, C, true);
    expect(puts).toEqual([9]);
  });
});
