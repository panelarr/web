// SPDX-License-Identifier: GPL-3.0-or-later

import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { db } from "@/mocks/db";
import { seedImport } from "@/mocks/imports";
import { mockUrl } from "@/mocks/op";
import { server } from "@/test/server";
import { AnswerStore, answersKey, forgetAnswers, RESEND } from "./answers";
import { type Import, type ImportItem, importQuery } from "./imports";

// What goes out while a round is under way, call by call: the server is held at each one.

const ID = "imp";
const row = (idx: number, entryId?: string) =>
  ({
    idx,
    title: `Title ${idx}`,
    outcome: entryId ? "ready" : "needs_choice",
    ...(entryId ? { entry_id: entryId } : {}),
    candidates: [],
  }) as unknown as ImportItem;

interface Call {
  idxs: number[];
  body: unknown;
  answer: () => void;
}

/** A store whose calls wait to be answered, with all of them resolved. */
function held() {
  const calls: Call[] = [];
  const reply = seedImport(db(), db().users[0]?.id as string);
  const item = db().imports.find((i) => i.import.id === reply.id)?.items[0];
  const wait = (idxs: number[], body: unknown, reply: object) =>
    new Promise<Response>((done) => {
      calls.push({ idxs, body, answer: () => done(HttpResponse.json(reply)) });
    });
  server.use(
    http.post(mockUrl("/me/imports/{id}/items/resolve"), async ({ request }) => {
      const { choices } = (await request.json()) as { choices: Array<{ idx: number }> };
      const results = choices.map(({ idx }) => ({ idx, status: "resolved" }));
      return wait(
        choices.map((c) => c.idx),
        choices,
        { results, resolved: results.length, skipped: 0, refused: 0 },
      );
    }),
    http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), async ({ request, params }) =>
      wait([Number(params.idx)], await request.json(), { ...item }),
    ),
  );
  const client = new QueryClient();
  const store = new AnswerStore(client, ID);
  client.setQueryData(answersKey(ID), store);
  return { calls, client, store };
}

const called = (calls: Call[], n: number) => expect.poll(() => calls.length).toBe(n);
const status = (store: AnswerStore, idx: number) => store.snapshot().get(idx)?.status;

/** 101 answers: a call of 100, then a call of one. */
function pickTwoCalls(store: AnswerStore) {
  for (let idx = 0; idx <= 100; idx++) store.answer(row(idx), { entryId: "ent_1" }, false);
}

describe("a row's lock", () => {
  const refused = () =>
    HttpResponse.json(
      { type: "about:blank", title: "Not allowed", status: 422, code: "not_allowed" },
      { status: 422, headers: { "Content-Type": "application/problem+json" } },
    );

  // Two ways out: the titles of a round in one call, and a single title saved at once, which
  // adds to the library (and so locks) only after apply.
  it.each([
    ["a call for many", "/me/imports/{id}/items/resolve", false],
    ["a title on its own", "/me/imports/{id}/items/{idx}/resolve", true],
  ] as const)("is released when %s fails", async (_, path, atOnce) => {
    const { client, store } = held();
    if (atOnce) client.setQueryData(importQuery(ID).queryKey, { state: "done", outcomes: [] } as unknown as Import);
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    server.use(
      http.post(mockUrl(path), async () => {
        await gate;
        return refused();
      }),
    );
    store.answer(row(0), { entryId: "ent_1" }, atOnce);
    const sent = atOnce ? undefined : store.sendPicked();
    await expect.poll(() => store.locked(0)).toBe(true);
    release();
    await sent;
    await expect.poll(() => status(store, 0)).toBe("failed");
    expect(store.locked(0)).toBe(false);
  });
});

describe("answers changed or stopped while a round is under way", () => {
  it("leaves a changed answer of a later call out, and locks the rows of the one out", async () => {
    const { calls, store } = held();
    pickTwoCalls(store);
    const sent = store.sendPicked();
    await called(calls, 1);
    expect(store.locked(0)).toBe(true);
    expect(store.locked(100)).toBe(false);
    store.answer(row(100), {}, false);
    calls[0]?.answer();
    expect(await sent).toMatchObject({ resolved: 100 });
    expect(calls).toHaveLength(1);
    expect(store.locked(0)).toBe(false);
    expect(store.snapshot().get(100)).toMatchObject({ status: "picked", want: {} });
  });

  it.each([
    ["stopping", ({ store }: ReturnType<typeof held>) => store.stop()],
    ["signing out", ({ client }: ReturnType<typeof held>) => client.clear()],
    ["deleting the import", ({ client }: ReturnType<typeof held>) => forgetAnswers(client, ID)],
  ])("sends no further call after %s", async (_, end) => {
    const test = held();
    const { calls, store } = test;
    pickTwoCalls(store);
    const sent = store.sendPicked();
    await called(calls, 1);
    end(test);
    calls[0]?.answer();
    await sent;
    expect(calls).toHaveLength(1);
  });

  it("sends no further call after Stop, Try again, Stop, once the first call is back", async () => {
    const { calls, store } = held();
    // Three calls' worth: 100, 100 and 1.
    for (let idx = 0; idx <= 200; idx++) store.answer(row(idx), { entryId: "ent_1" }, false);
    const first = store.sendPicked();
    await called(calls, 1);
    store.stop();
    store.retry(false);
    await called(calls, 2);
    calls[0]?.answer();
    await first;
    store.stop();
    calls[1]?.answer();
    await expect.poll(() => status(store, 100)).toBe("saved");
    expect(calls).toHaveLength(2);
    expect(status(store, 200)).toBe("failed");
  });

  it("is no longer stopping once the answers are sent again", async () => {
    const delays = RESEND.delays;
    // The round after the first waits long, so the state can be read while it's on.
    RESEND.delays = [20, 60_000];
    try {
      const { store } = held();
      let release = () => {};
      const gate = new Promise<void>((done) => {
        release = done;
      });
      let sent = 0;
      server.use(
        http.post(mockUrl("/me/imports/{id}/items/resolve"), async ({ request }) => {
          const { choices } = (await request.json()) as { choices: Array<{ idx: number }> };
          // The second call is held until it's let go; every call finds the source busy.
          if (++sent === 2) await gate;
          return HttpResponse.json({
            results: choices.map(({ idx }) => ({ idx, status: "refused", code: "source_busy", message: "busy" })),
            resolved: 0,
            skipped: 0,
            refused: choices.length,
          });
        }),
      );
      for (const idx of [0, 1]) store.answer(row(idx), { entryId: "ent_1" }, false);
      void store.sendPicked();
      await expect.poll(() => sent).toBe(2);
      store.stop();
      expect(store.busy()?.stopping).toBe(true);
      release();
      await expect.poll(() => status(store, 0)).toBe("failed");
      await expect.poll(() => store.busy()).toBeUndefined();
      store.retry(false);
      // Sent again and found busy once more: the rounds go on, and no longer say they are stopping.
      await expect.poll(() => sent).toBeGreaterThanOrEqual(3);
      await expect.poll(() => store.busy()?.stopping).toBe(false);
      store.stop();
      await expect.poll(() => store.busy()).toBeUndefined();
    } finally {
      RESEND.delays = delays;
    }
  });

  it("shows the call under way as saved after Stop, and the rest as not sent", async () => {
    const { calls, store } = held();
    pickTwoCalls(store);
    const sent = store.sendPicked();
    await called(calls, 1);
    store.stop();
    expect(status(store, 100)).toBe("failed");
    expect(status(store, 0)).toBe("saving");
    calls[0]?.answer();
    await sent;
    expect(status(store, 0)).toBe("saved");
    expect(store.snapshot().get(100)?.error).toBe("Not sent: you stopped before its turn.");
  });

  it.each([
    ["stopping", ({ store }: ReturnType<typeof held>) => store.stop()],
    ["signing out", ({ client }: ReturnType<typeof held>) => client.clear()],
  ])("sends no further title one by one after %s", async (_, end) => {
    const test = held();
    const { calls, store } = test;
    // Titles with an entry already are changed one at a time.
    for (const idx of [0, 1]) store.answer(row(idx, "ent_1"), {}, false);
    const sent = store.sendPicked();
    await called(calls, 1);
    end(test);
    calls[0]?.answer();
    await sent;
    expect(calls).toHaveLength(1);
  });
});
