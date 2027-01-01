// SPDX-License-Identifier: GPL-3.0-or-later

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStream } from "./events";
import { MAX_WAIT_MS, QUIET_MS } from "./library-refresh";

const KEY = ["library-index"];
const entries = [{ work: { id: "w" } }];

let stream: EventStream;
let client: QueryClient;
let reads: number;
/** Ends the read under way; set when reads are held back. */
let answer: (() => void) | undefined;
let held: boolean;
let unsubscribe: () => void;

/** As a page that uses the library does (the library's own, or a series'). */
async function use() {
  const observer = new QueryObserver(client, {
    queryKey: KEY,
    queryFn: async () => {
      reads++;
      if (held) await new Promise<void>((done) => (answer = done));
      return entries;
    },
    staleTime: 60_000,
  });
  unsubscribe = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
}

const send = (type: string, data: object = { work_id: "w" }) => stream.dispatch(type, JSON.stringify(data));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const hide = (hidden: boolean) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(hidden ? "hidden" : "visible");
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient();
  stream = new EventStream(client, "http://localhost/api/v1/events");
  stream.start();
  reads = 0;
  held = false;
  answer = undefined;
  unsubscribe = () => {};
});

afterEach(() => {
  unsubscribe();
  stream.stop();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("reading the library again after events", () => {
  it.each(["progress.synced", "chapters.new", "chapter.downloaded", "bookmarks.changed", "work.updated"])(
    "reads it once after %s, when events pause",
    async (type) => {
      stream.showLibrary();
      await use();
      send(type);
      send(type);
      await pass(QUIET_MS - 1);
      expect(reads).toBe(1);
      await pass(1);
      expect(reads).toBe(2);
      await pass(MAX_WAIT_MS);
      expect(reads).toBe(2);
    },
  );

  it("doesn't wait for a pause for ever", async () => {
    stream.showLibrary();
    await use();
    const every = QUIET_MS / 2;
    for (let waited = 0; waited < MAX_WAIT_MS; waited += every) {
      expect(reads).toBe(1);
      send("chapters.new");
      await pass(every);
    }
    expect(reads).toBe(2);
  });

  it("asks nothing while the library isn't shown, and leaves it out of date", async () => {
    const leave = stream.showLibrary();
    await use();
    leave();
    // A series page goes on using the library; its own page is away.
    for (let page = 0; page < 20; page++) {
      send("progress.synced", { work_id: "w", chapter_id: `c${page}`, completed: true });
      await pass(QUIET_MS * 2);
    }
    expect(reads).toBe(1);
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(true);
  });

  it("waits for a hidden tab to come back", async () => {
    stream.showLibrary();
    await use();
    hide(true);
    send("chapters.new");
    await pass(MAX_WAIT_MS * 2);
    expect(reads).toBe(1);
    hide(false);
    await pass(QUIET_MS);
    expect(reads).toBe(2);
    // Once only.
    hide(true);
    hide(false);
    await pass(MAX_WAIT_MS);
    expect(reads).toBe(2);
  });

  it("reads again after a read that an event came in during, without cutting it off", async () => {
    stream.showLibrary();
    held = true;
    await use();
    send("chapters.new");
    await pass(MAX_WAIT_MS * 2);
    expect(reads).toBe(1);
    held = false;
    answer?.();
    await pass(QUIET_MS);
    expect(reads).toBe(2);
  });

  it("keeps it out of date when that read ends while the library isn't shown", async () => {
    held = true;
    await use();
    send("chapters.new");
    held = false;
    answer?.();
    await pass(MAX_WAIT_MS);
    expect(reads).toBe(1);
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(true);
  });

  it("doesn't read a second time what was read since the event", async () => {
    stream.showLibrary();
    await use();
    send("chapters.new");
    await client.refetchQueries({ queryKey: KEY });
    await pass(MAX_WAIT_MS);
    expect(reads).toBe(2);
  });

  it("still reads it after a view's condition was asked in the meantime", async () => {
    stream.showLibrary();
    await use();
    send("chapters.new");
    await pass(QUIET_MS / 4);
    await client.fetchQuery({ queryKey: [...KEY, { matches: "unread > 0" }], queryFn: () => [] });
    await pass(QUIET_MS);
    expect(reads).toBe(2);
  });

  it("skips works that aren't in the library", async () => {
    stream.showLibrary();
    await use();
    for (const type of ["progress.synced", "chapters.new", "chapter.downloaded", "work.updated"]) {
      send(type, { work_id: "other" });
    }
    await pass(MAX_WAIT_MS);
    expect(reads).toBe(1);
  });

  it("marks it out of date after a lost connection, shown or not", async () => {
    await use();
    unsubscribe();
    await pass(0);
    const source = (stream as unknown as { source: EventTarget }).source;
    // The first connection was made as the stream started: this one is a reconnect.
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(false);
    source.dispatchEvent(new MessageEvent("ready"));
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(true);
    expect(reads).toBe(1);
  });
});
