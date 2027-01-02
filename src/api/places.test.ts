// SPDX-License-Identifier: GPL-3.0-or-later

import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminUser, me, readerUser } from "@/mocks/data";
import { mockUrl, problem } from "@/mocks/op";
import { server } from "@/test/server";
import { $api } from "./client";
import { PAGE_LIST } from "./page-lists";
import { forgetPage, meetPerson, page as thisPage } from "./person";
import {
  askPlaces,
  joinedPlaces,
  lastPlace,
  markPlaces,
  notePlace,
  savePlace,
  sendWaiting,
  syncedPlace,
} from "./places";
import { createQueryClient } from "./query-client";
import type { components } from "./schema.gen";

type ChapterPages = components["schemas"]["ChapterPages"];
type Progress = components["schemas"]["ChapterProgress"];

const W = "0d5f6a7e-0000-4000-8000-000000000001";
const C = "0d5f6a7e-0000-4000-8000-000000000002";
const HOUR = 3_600_000;

type User = typeof adminUser | typeof readerUser;
/** Who the browser is signed in as. Any tab can change it, and each session has a token of its own. */
let session: { user: User; token: string };
let sessions = 0;
function signIn(user: User) {
  session = { user, token: `token-${++sessions}` };
  // biome-ignore lint/suspicious/noDocumentCookie: the server sets this cookie; the test plays the server
  document.cookie = `panelarr_csrf=${session.token}; path=/`;
}

/** The server's word: its place in the chapter, by its own clock, and the pages saved there. */
let theirs: Progress | undefined;
let puts: number[];
/** What the server was asked, in order. */
let asked: string[];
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
  asked = [];
  online = true;
  skew = 0;
  vi.spyOn(thisPage, "reload").mockImplementation(() => {});
  signIn(adminUser);
  server.use(
    http.get(mockUrl("/me"), () => {
      asked.push("me");
      return online ? HttpResponse.json({ ...me, user: session.user }) : HttpResponse.error();
    }),
    http.get(mockUrl("/works/{work_id}/progress"), () => {
      asked.push("places");
      if (!online) return HttpResponse.error();
      const date = new Date(Date.now() + skew).toUTCString();
      return HttpResponse.json({ chapters: theirs ? [theirs] : [] }, { headers: { date } });
    }),
    http.get(mockUrl("/works/{work_id}/chapters/{chapter_id}"), ({ params }) => chapterNow(String(params.chapter_id))),
    http.put(mockUrl("/chapters/{chapter_id}/progress"), async ({ request }) => {
      if (!online) return HttpResponse.error();
      if (request.headers.get("X-CSRF-Token") !== session.token) return problem(403, "csrf_failed", "Forbidden");
      const { page } = (await request.json()) as { page: number };
      puts.push(page);
      theirs = place(page, Date.now() + skew);
      return HttpResponse.json(theirs);
    }),
  );
});

/** A chapter as the server has it: one joined with another answers with that one's ID. */
function chapterNow(id: string, now = id) {
  const chapter: components["schemas"]["UnifiedChapter"] = {
    id: now,
    title: "Chapter 1",
    display_title: "",
    number: 1,
    extra: false,
    available: true,
    new: false,
    variants: 1,
    reason: "",
    pinned: false,
    downloaded: false,
    bookmarked: false,
    created_at: "2026-10-10T18:00:00Z",
  };
  return HttpResponse.json({ chapter, variants: [] });
}

/** The app as opened by a user, with the chapter's page list kept from earlier. */
function open(progress?: Progress) {
  meetPerson(session.user.id, session.token);
  const client = createQueryClient();
  client.setQueryData($api.queryOptions("get", "/me").queryKey, { ...me, user: session.user } as never);
  client.setQueryData(["get", PAGE_LIST, { params: { path: { chapter_id: C } } }], list(progress));
  return client;
}
type Client = ReturnType<typeof open>;
const at = (client: Client) => lastPlace(client, C)?.page;
const read = async (client: Client, page: number) => {
  notePlace(client, list(), page);
  await savePlace(client, C);
};
const elsewhere = (page: number) => ({ work_id: W, chapter_id: C, page, completed: false });
/** Long enough for what was started without being awaited. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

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
    const sending = savePlace(client, C);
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
    await savePlace(client, C); // the reader closes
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

describe("a save that failed", () => {
  const H = (hours: number) => Date.now() + hours * HOUR;
  /** Page 9 read here while nothing gets through. */
  const fail = async (client: Client, page = 9) => {
    online = false;
    await read(client, page);
    online = true;
    asked = [];
  };
  /** Every caller there is: each has to keep to the same rules. */
  const WAYS: Record<string, (client: Client) => unknown> = {
    opening: (client) => askPlaces(client, W),
    "the connection coming back": (client) => sendWaiting(client),
    leaving: (client) => savePlace(client, C),
    "an event": (client) => syncedPlace(client, { work_id: W }),
  };
  const ways = Object.entries(WAYS);
  /** Long enough for whatever would be sent. */

  afterEach(() => vi.useRealTimers());

  it.each(ways)("is where the chapter opens, and is sent by %s", async (_, way) => {
    theirs = place(2, H(-1));
    const client = open(theirs);
    await fail(client);
    expect(at(client)).toBe(9);
    await way(client);
    await waitFor(() => expect(puts).toEqual([9]));
    await settled();
    sendWaiting(client);
    await settled();
    expect(puts).toEqual([9]);
    expect(at(client)).toBe(9);
  });

  describe("never goes to another account", () => {
    it.each(ways)("by %s", async (_, way) => {
      for (const known of [undefined, place(2, H(-1))]) {
        // Each time a page of its own, as this user opens it.
        forgetPage();
        sessionStorage.clear();
        puts = [];
        signIn(adminUser);
        theirs = known;
        const client = open(known);
        await fail(client);
        // In another tab. The new user's own place is none of this one's business either.
        signIn(readerUser);
        for (theirs of [undefined, place(14, H(1))]) {
          // Not awaited: the page is built anew, and nothing of it settles any more.
          void way(client);
          await settled();
          expect(puts).toEqual([]);
          expect(at(client)).toBe(9);
        }
        expect(thisPage.reload).toHaveBeenCalled();
      }
    });

    it("also when they sign in after the question, or while it's asked", async () => {
      for (const at of ["/me", "/works/{work_id}/progress"] as const) {
        forgetPage();
        sessionStorage.clear();
        puts = [];
        signIn(adminUser);
        const client = open();
        await fail(client);
        server.use(
          http.get(
            mockUrl(at),
            () => {
              const answer = HttpResponse.json(at === "/me" ? { ...me, user: session.user } : { chapters: [] });
              signIn(readerUser);
              return answer;
            },
            { once: true },
          ),
        );
        void askPlaces(client, W);
        await settled();
        expect(puts, at).toEqual([]);
        expect(lastPlace(client, C)?.page).toBe(9);
      }
    });

    it("and the server refuses it in a session begun while it's on its way", async () => {
      const client = open();
      await fail(client);
      const tokens: (string | null)[] = [];
      const was = session.token;
      server.use(
        http.put(mockUrl("/chapters/{chapter_id}/progress"), ({ request }) => {
          tokens.push(request.headers.get("X-CSRF-Token"));
          signIn(readerUser);
          return problem(403, "csrf_failed", "Forbidden");
        }),
      );
      await askPlaces(client, W);
      await waitFor(() => expect(tokens).toEqual([was]));
      await settled();
      // Not a refusal of the place: it waits on.
      expect(at(client)).toBe(9);
    });

    it("nor does what is being read, in a tab opened by the user before", async () => {
      const client = open();
      await read(client, 5);
      signIn(readerUser);
      void read(client, 6);
      void savePlace(client, C, true);
      await settled();
      expect(puts).toEqual([5]);
      expect(thisPage.reload).toHaveBeenCalled();
    });

    it("nor is it dropped for a place of theirs", async () => {
      const client = open();
      await fail(client);
      // The first answer is still this user's, the second the other's.
      let first = () => {};
      const answered = new Promise<void>((resolve) => {
        first = resolve;
      });
      server.use(
        http.get(mockUrl("/me"), () => {
          const answer = HttpResponse.json({ ...me, user: session.user });
          signIn(readerUser);
          first();
          return answer;
        }),
        http.get(mockUrl("/works/{work_id}/progress"), async () => {
          await answered;
          return HttpResponse.json({ chapters: [place(14, H(1))] });
        }),
      );
      void askPlaces(client, W);
      await settled();
      expect(at(client)).toBe(9);
      expect(puts).toEqual([]);
    });

    it("nor in the instant between looking and sending", async () => {
      const client = open();
      await read(client, 5);
      notePlace(client, list(), 6);
      const was = document.cookie;
      const cookie = vi.spyOn(Document.prototype, "cookie", "get").mockImplementationOnce(() => {
        signIn(readerUser);
        return was;
      });
      void savePlace(client, C);
      await settled();
      cookie.mockRestore();
      expect(puts).toEqual([5]);
      expect(at(client)).toBe(6);
    });

    it("also when they sign in while the user is being asked for", async () => {
      const client = createQueryClient();
      server.use(
        http.get(
          mockUrl("/me"),
          () => {
            const answer = HttpResponse.json({ ...me, user: session.user });
            signIn(readerUser);
            return answer;
          },
          { once: true },
        ),
      );
      await client.fetchQuery($api.queryOptions("get", "/me"));
      void read(client, 9);
      await settled();
      expect(puts).toEqual([]);
    });

    it("also when they sign in between the user being loaded and the first place", async () => {
      const client = createQueryClient();
      await client.fetchQuery($api.queryOptions("get", "/me"));
      await settled();
      signIn(readerUser);
      void read(client, 5);
      await settled();
      expect(puts).toEqual([]);
      expect(at(client)).toBe(5);
    });

    it("and the same user's new session, begun in another tab, goes on saving", async () => {
      const client = open();
      await read(client, 5);
      signIn(adminUser);
      await read(client, 6);
      await waitFor(() => expect(puts).toEqual([5, 6]));
      asked = [];
      await read(client, 7);
      expect([asked, puts]).toEqual([[], [5, 6, 7]]);
    });

    it("and is there when its user signs in again in this tab, for nobody else", async () => {
      const client = open();
      await fail(client);
      const as = (user: User) => {
        client.clear();
        signIn(user);
        client.setQueryData($api.queryOptions("get", "/me").queryKey, { ...me, user } as never);
      };
      as(readerUser);
      sendWaiting(client);
      await settled();
      expect(at(client)).toBeUndefined();
      expect(puts).toEqual([]);
      as(adminUser);
      expect(at(client)).toBe(9);
      sendWaiting(client);
      await waitFor(() => expect(puts).toEqual([9]));
    });
  });

  describe("two saves of one chapter on their way at once, the second as the tab is hidden", () => {
    for (const secondFails of [false, true]) {
      it(`leave nothing stuck when the second ${secondFails ? "fails" : "gets through"}`, async () => {
        const answers: ((response: Response) => void)[] = [];
        const held = () => new Promise<Response>((answer) => answers.push(answer));
        server.use(http.put(mockUrl("/chapters/{chapter_id}/progress"), held, { once: true }));
        const client = open();
        notePlace(client, list(), 4);
        const first = savePlace(client, C);
        await waitFor(() => expect(answers).toHaveLength(1));
        server.use(http.put(mockUrl("/chapters/{chapter_id}/progress"), held, { once: true }));
        notePlace(client, list(), 5);
        const second = savePlace(client, C, true);
        await waitFor(() => expect(answers).toHaveLength(2));
        theirs = place(4, Date.now());
        answers[0]?.(HttpResponse.json(theirs));
        await first;
        if (!secondFails) theirs = place(5, Date.now());
        answers[1]?.(secondFails ? HttpResponse.error() : HttpResponse.json(theirs));
        await second;
        // The one that failed goes out once the server has been asked.
        if (secondFails) {
          await askPlaces(client, W);
          await waitFor(() => expect(puts).toEqual([5]));
          await waitFor(() => expect(theirs?.page).toBe(5));
          await settled();
        }
        // Another device reads on, and this tab follows.
        theirs = place(14, Date.now() + HOUR);
        await askPlaces(client, W);
        expect(at(client)).toBe(14);
      });
    }
  });

  it("nor is a newer page taken for unread when the first save is answered after the question was asked", async () => {
    const answers: ((response: Response) => void)[] = [];
    const held = () => new Promise<Response>((answer) => answers.push(answer));
    server.use(http.put(mockUrl("/chapters/{chapter_id}/progress"), held, { once: true }));
    const client = open();
    notePlace(client, list(), 4);
    const first = savePlace(client, C);
    await waitFor(() => expect(answers).toHaveLength(1));
    notePlace(client, list(), 5);
    let release: () => void = () => {};
    server.use(
      http.get(
        mockUrl("/me"),
        async () => {
          await new Promise<void>((r) => {
            release = r;
          });
          return HttpResponse.json({ ...me, user: session.user });
        },
        { once: true },
      ),
    );
    const question = askPlaces(client, W); // the server has nothing yet
    await settled();
    answers[0]?.(HttpResponse.json(place(4, Date.now())));
    await first;
    release();
    await question;
    await settled();
    expect(lastPlace(client, C)).toMatchObject({ page: 5 });
  });

  describe("one save of a chapter at a time", () => {
    /** Each save waits here until it's answered; the server takes it then, unless it did before. */
    let held: { page: number; answer: (response?: Response) => void }[];
    const hold = () => {
      held = [];
      server.use(
        http.put(mockUrl("/chapters/{chapter_id}/progress"), async ({ request }) => {
          const { page } = (await request.json()) as { page: number };
          return new Promise<Response>((resolve) =>
            held.push({
              page,
              answer: (response) => {
                if (response) return resolve(response);
                puts.push(page);
                theirs = place(page, Date.now() + skew);
                resolve(HttpResponse.json(theirs));
              },
            }),
          );
        }),
      );
    };
    const sent = () => held.map(({ page }) => page);
    const arrived = (count: number) => waitFor(() => expect(held).toHaveLength(count));
    const save = (client: Client, page: number, closing = false) => {
      notePlace(client, list(), page);
      return savePlace(client, C, closing);
    };
    const hidden = () => {
      const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      state.mockRestore();
    };

    it("the newest waits for the one on its way", async () => {
      hold();
      const client = open();
      const saves = [save(client, 4)];
      await arrived(1);
      saves.push(save(client, 5), save(client, 6));
      await settled();
      expect(sent()).toEqual([4]);
      held[0]?.answer();
      await arrived(2);
      held[1]?.answer();
      await Promise.all(saves);
      expect(sent()).toEqual([4, 6]);
      expect(at(client)).toBe(6);
    });

    it("also behind a save that had waited, which can't arrive after it then", async () => {
      const client = open();
      await fail(client, 5);
      hold();
      await askPlaces(client, W);
      await arrived(1);
      const newer = save(client, 8);
      await settled();
      expect(sent()).toEqual([5]);
      held[0]?.answer();
      await arrived(2);
      held[1]?.answer();
      await newer;
      expect(theirs?.page).toBe(8);
    });

    it.each([
      ["the page is hidden", hidden],
      ["the tab closes", () => window.dispatchEvent(new Event("pagehide"))],
    ])("but goes at once when %s while it waits, the reader already left", async (_, go) => {
      hold();
      const client = open();
      const first = save(client, 4);
      await arrived(1);
      const left = save(client, 5); // the reader closes
      await settled();
      expect(sent()).toEqual([4]);
      go();
      await arrived(2);
      expect(sent()).toEqual([4, 5]);
      for (const one of held) one.answer();
      await Promise.all([first, left]);
    });

    it("after a long hang, sends the newest page once and without asking the server first", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      hold();
      const client = open();
      const saves = [save(client, 4)];
      await arrived(1);
      saves.push(save(client, 5), save(client, 6), save(client, 7));
      vi.setSystemTime(Date.now() + 20_000);
      held[0]?.answer(HttpResponse.error());
      await arrived(2);
      held[1]?.answer();
      await Promise.all(saves);
      expect(sent()).toEqual([4, 7]);
      expect(asked).toEqual([]);
    });

    describe("after a sleep, when the save on its way gives up long after the newest page was read", () => {
      /** Four pages read behind a hanging save, which is answered with a failure after 40 s. */
      const sleep = async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        hold();
        const client = open();
        const saves = [save(client, 4)];
        await arrived(1);
        saves.push(save(client, 5), save(client, 6), save(client, 7));
        vi.setSystemTime(Date.now() + 40_000);
        return { client, saves };
      };
      /** The server's word on its places doesn't come until asked for. */
      const holdPlaces = () => {
        const waiting: (() => void)[] = [];
        let all = false;
        server.use(
          http.get(mockUrl("/works/{work_id}/progress"), async () => {
            asked.push("places");
            if (!all) await new Promise<void>((resolve) => waiting.push(resolve));
            return HttpResponse.json(
              { chapters: theirs ? [theirs] : [] },
              { headers: { date: new Date().toUTCString() } },
            );
          }),
        );
        /** Answers one of the questions, by its turn, or all of them and any to come. */
        return (turn?: number) => {
          if (turn !== undefined) return waiting[turn]?.();
          all = true;
          for (const answer of waiting) answer();
        };
      };

      it("asks the server once for all that waited, then sends the newest page", async () => {
        const { saves } = await sleep();
        held[0]?.answer(HttpResponse.error());
        await arrived(2);
        held[1]?.answer();
        await Promise.all(saves);
        expect([sent(), asked.sort()]).toEqual([
          [4, 7],
          ["me", "places"],
        ]);
      });

      it.each([
        ["the page is hidden", "while the server is asked"],
        ["the tab closes", "while the server is asked"],
        ["the page is hidden", "before the save gives up"],
        ["the tab closes", "before the save gives up"],
      ])("sends the newest page when %s %s", async (how, when) => {
        const answer = holdPlaces();
        const { client, saves } = await sleep();
        if (when === "while the server is asked") {
          held[0]?.answer(HttpResponse.error());
          await waitFor(() => expect(asked).toContain("places"));
        }
        if (how === "the page is hidden") hidden();
        else window.dispatchEvent(new Event("pagehide"));
        // As the reader does on both.
        const closed = savePlace(client, C, true);
        await arrived(2);
        expect(sent()).toEqual([4, 7]);
        held[0]?.answer(HttpResponse.error());
        held[1]?.answer();
        answer();
        await Promise.all([...saves, closed]);
        await settled();
        expect(sent()).toEqual([4, 7]);
      });

      it.each([
        ["just under two minutes ago", 119_000, [4, 7]],
        ["two minutes ago", 120_000, [4]],
        ["hours ago", 8 * HOUR, [4]],
        ["later than now, by a clock set back", -1_000, [4]],
      ])("a closing tab, with the newest page read %s", async (_, age, expected) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        hold();
        const client = open();
        const saves = [save(client, 4)];
        await arrived(1);
        saves.push(save(client, 7));
        vi.setSystemTime(Date.now() + age);
        const closed = savePlace(client, C, true);
        await settled();
        expect(sent()).toEqual(expected);
        window.dispatchEvent(new Event("pagehide"));
        for (const one of held) one.answer();
        await Promise.all([...saves, closed]);
        await settled();
        expect(sent()).toEqual(expected);
      });

      it("but not once the server couldn't be asked", async () => {
        const { client, saves } = await sleep();
        online = false;
        held[0]?.answer(HttpResponse.error());
        await Promise.all(saves);
        online = true;
        await savePlace(client, C, true);
        await settled();
        expect(sent()).toEqual([4]);
        expect(at(client)).toBe(7);
      });

      it("nor over another device's save heard of meanwhile", async () => {
        const answer = holdPlaces();
        const { client, saves } = await sleep();
        theirs = place(12, Date.now());
        syncedPlace(client, elsewhere(12));
        void savePlace(client, C, true);
        await settled();
        expect(sent()).toEqual([4]);
        held[0]?.answer(HttpResponse.error());
        answer();
        await Promise.all(saves);
        await settled();
        expect(sent()).toEqual([4]);
        await waitFor(() => expect(at(client)).toBe(12));
      });
    });

    describe("after such a sleep, once told of something newer, sends no held page", () => {
      /** Page 4 hangs, and page 7, read behind it, is 40 s old. */
      const hang = async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        hold();
        const client = open();
        const saves = [save(client, 4)];
        await arrived(1);
        saves.push(save(client, 7));
        vi.setSystemTime(Date.now() + 40_000);
        return { client, saves };
      };
      const close = async (client: Client) => {
        void savePlace(client, C, true);
        await settled();
        expect(sent()).toEqual([4]);
      };
      /** The server's word on its places, each question answered when told to. */
      const holdPlaces = () => {
        const waiting: (() => void)[] = [];
        server.use(
          http.get(mockUrl("/works/{work_id}/progress"), async () => {
            asked.push("places");
            await new Promise<void>((resolve) => waiting.push(resolve));
            return HttpResponse.json(
              { chapters: theirs ? [theirs] : [] },
              { headers: { date: new Date().toUTCString() } },
            );
          }),
        );
        return waiting;
      };
      const askedFor = (what: string) => waitFor(() => expect(asked).toContain(what));

      it.each([
        ["a mark made on another device", { work_id: W }],
        [
          "a save there under the chapter's new ID",
          { work_id: W, chapter_id: "0d5f6a7e-0000-4000-8000-000000000003", page: 12, completed: false },
        ],
      ])("%s", async (_, event) => {
        holdPlaces();
        const { client } = await hang();
        syncedPlace(client, event);
        await close(client);
      });

      it("an answer that comes too late to be taken", async () => {
        const waiting = holdPlaces();
        const { client, saves } = await hang();
        held[0]?.answer(HttpResponse.error());
        await askedFor("places");
        vi.setSystemTime(Date.now() + 31_000);
        theirs = place(12, Date.now());
        await waitFor(() => expect(waiting).toHaveLength(1));
        waiting[0]?.();
        await Promise.all(saves);
        await close(client);
      });

      it("an answer passed over, as the save on its way was answered meanwhile", async () => {
        const waiting = holdPlaces();
        const { client } = await hang();
        void askPlaces(client, W);
        await waitFor(() => expect(waiting).toHaveLength(1));
        held[0]?.answer();
        await waitFor(() => expect(waiting).toHaveLength(2));
        theirs = place(12, Date.now());
        waiting[0]?.();
        await settled();
        await close(client);
      });

      it("an answer, while the user is still being asked for", async () => {
        server.use(http.get(mockUrl("/me"), () => new Promise<never>(() => {})));
        const { client } = await hang();
        theirs = place(12, Date.now());
        held[0]?.answer(HttpResponse.error());
        await askedFor("places");
        await settled();
        await close(client);
      });

      it("that the chapter isn't named any more, though it can't be looked up", async () => {
        server.use(http.get(mockUrl("/works/{work_id}/chapters/{chapter_id}"), () => HttpResponse.error()));
        const { client, saves } = await hang();
        held[0]?.answer(HttpResponse.error());
        await Promise.all(saves);
        await close(client);
      });

      it("a page list naming a later place of another device drops the held page", async () => {
        const { client } = await hang();
        client.setQueryData(["get", PAGE_LIST, { params: { path: { chapter_id: C } } }], list(place(12, Date.now())));
        await close(client);
        expect(at(client)).toBe(12);
      });
    });

    it("gives up an answer that is too long in coming, and the next goes out", async () => {
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(limit.signal);
      hold();
      const client = open();
      const first = save(client, 4);
      await arrived(1);
      const next = save(client, 5);
      limit.abort();
      await arrived(2);
      expect(timeout).toHaveBeenCalledWith(30_000);
      held[1]?.answer();
      await Promise.all([first, next]);
      expect(at(client)).toBe(5);
      timeout.mockRestore();
    });

    describe("a save whose answer is lost, with a page read on meanwhile", () => {
      /** The server takes it after that page was read, by a clock that says so. */
      const lose = () => {
        skew = HOUR;
        theirs = place(4, Date.now() + skew);
        held[0]?.answer(HttpResponse.error());
      };
      const start = async () => {
        hold();
        const client = open();
        const first = save(client, 4);
        await arrived(1);
        const next = save(client, 5);
        return { client, first, next };
      };

      it("the newer page is sent after it", async () => {
        const { client, first, next } = await start();
        lose();
        await arrived(2);
        held[1]?.answer();
        await Promise.all([first, next]);
        expect([sent(), at(client), theirs?.page]).toEqual([[4, 5], 5, 5]);
      });

      it("isn't fallen back to by a question asked before it's answered", async () => {
        const { client, first, next } = await start();
        skew = HOUR;
        theirs = place(4, Date.now() + skew);
        await askPlaces(client, W);
        await settled();
        expect([sent(), at(client)]).toEqual([[4], 5]);
        held[0]?.answer(HttpResponse.error());
        await arrived(2);
        held[1]?.answer();
        await Promise.all([first, next]);
        expect([sent(), at(client)]).toEqual([[4, 5], 5]);
      });

      it("isn't fallen back to when the newer page failed too", async () => {
        const { client, first, next } = await start();
        lose();
        await arrived(2);
        held[1]?.answer(HttpResponse.error());
        await Promise.all([first, next]);
        await askPlaces(client, W);
        await arrived(3);
        expect([sent(), at(client)]).toEqual([[4, 5, 5], 5]);
        held[2]?.answer();
      });

      it.each([-HOUR, 0])("also with the server's clock off by %i ms", async (off) => {
        const { client, first, next } = await start();
        skew = off;
        theirs = place(4, Date.now() + skew);
        held[0]?.answer(HttpResponse.error());
        await arrived(2);
        held[1]?.answer(HttpResponse.error());
        await Promise.all([first, next]);
        await askPlaces(client, W);
        await arrived(3);
        expect([sent(), at(client)]).toEqual([[4, 5, 5], 5]);
        held[2]?.answer();
      });

      it("a save the server refused is not taken for one of ours", async () => {
        const client = open();
        server.use(
          http.put(mockUrl("/chapters/{chapter_id}/progress"), () => problem(429, "rate_limited", "Slow down"), {
            once: true,
          }),
        );
        await read(client, 4);
        await fail(client, 5);
        theirs = place(4, Date.now() + HOUR); // read on another device
        await askPlaces(client, W);
        await settled();
        expect([puts, at(client)]).toEqual([[], 4]);
      });
    });
  });

  describe("after reading offline, a later place of another device", () => {
    const MINUTE = 60_000;
    it.each([
      { pages: [3, 4, 5, 6, 7, 8, 9, 10], there: 7, after: 10 * MINUTE, off: 0 },
      { pages: [3, 4, 5, 6, 7, 8, 9, 10, 4], there: 9, after: 10 * MINUTE, off: 0 },
      { pages: [3, 4, 5, 6, 7, 8, 9, 10, 4], there: 9, after: 10 * MINUTE, off: HOUR },
      // A server behind by an hour dates anything sooner than that before what was read here.
      { pages: [3, 4, 5, 6, 7, 8, 9, 10, 4], there: 9, after: 2 * HOUR, off: -HOUR },
      { pages: [3, 4, 5, 6, 7, 8, 9, 10, 4], there: 9, after: 2 * HOUR, off: HOUR },
    ])("stays, on a page tried here: $there, $after ms later, clock off $off", async (c) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      skew = c.off;
      theirs = place(2, Date.now() + skew - HOUR);
      const client = open(theirs);
      online = false;
      for (const page of c.pages) await read(client, page);
      online = true;
      vi.setSystemTime(Date.now() + c.after);
      theirs = place(c.there, Date.now() + skew);
      await askPlaces(client, W);
      await settled();
      expect([puts, at(client)]).toEqual([[], c.there]);
    });
  });

  describe("never goes over something newer", () => {
    it.each(ways)("by %s: the later place of another device stays", async (_, way) => {
      const client = open();
      await fail(client);
      theirs = place(14, H(1));
      await way(client);
      await waitFor(() => expect(at(client)).toBe(14));
      expect(puts).toEqual([]);
    });

    it.each(ways)("by %s: without an answer it goes on waiting", async (_, way) => {
      const client = open();
      await fail(client);
      for (const path of ["/me", "/works/{work_id}/progress"] as const) {
        server.use(http.get(mockUrl(path), () => HttpResponse.error(), { once: true }));
        await way(client);
        await settled();
        expect(puts).toEqual([]);
        expect(at(client)).toBe(9);
      }
    });

    it("with no time to ask, it stays; what was just read goes out without asking", async () => {
      const client = open();
      await fail(client);
      await savePlace(client, C, true);
      expect([asked, puts]).toEqual([[], []]);
      notePlace(client, list(), 10);
      await savePlace(client, C, true);
      expect([asked, puts]).toEqual([[], [10]]);
    });

    it("nor does a page read before the computer slept", async () => {
      const client = open();
      notePlace(client, list(), 5);
      vi.useFakeTimers({ toFake: ["Date"], now: H(8) });
      theirs = place(14, H(-1));
      await savePlace(client, C);
      await waitFor(() => expect(at(client)).toBe(14));
      expect(puts).toEqual([]);
    });

    it("and an answer that comes after such a sleep isn't what the server says now", async () => {
      const client = open();
      await fail(client);
      server.use(
        http.get(mockUrl("/works/{work_id}/progress"), () => {
          vi.useFakeTimers({ toFake: ["Date"], now: H(8) });
          return HttpResponse.json({ chapters: [] });
        }),
      );
      await askPlaces(client, W);
      await settled();
      expect(puts).toEqual([]);
      expect(at(client)).toBe(9);
    });
  });

  it("gives way to a chapter marked unread since, told by the event or asked on opening", async () => {
    for (const from of ["a save here", "an answer", "a page list"]) {
      for (const told of [true, false]) {
        theirs = place(4, H(-1));
        const client = open(from === "a page list" ? theirs : undefined);
        if (from === "a save here") await read(client, 5);
        if (from === "an answer") await askPlaces(client, W);
        puts = [];
        await fail(client, 8);
        await fail(client, 9);
        theirs = undefined;
        if (told) syncedPlace(client, { work_id: W });
        else await askPlaces(client, W);
        await waitFor(() => expect(lastPlace(client, C), from).toMatchObject({ page: 0, completed: false }));
        sendWaiting(client);
        await settled();
        expect(puts, from).toEqual([]);
      }
    }
  });

  it("gives way to that also when the save before it was answered after reading on", async () => {
    const client = open();
    notePlace(client, list(), 8);
    const sending = savePlace(client, C);
    notePlace(client, list(), 9);
    await sending;
    theirs = undefined;
    await askPlaces(client, W);
    expect(lastPlace(client, C)).toMatchObject({ page: 0, completed: false });
    expect(puts).toEqual([8]);
  });

  it("is sent when it was read after the chapter was marked unread", async () => {
    const client = open(place(6, H(-1)));
    markPlaces(client, W, [C], false);
    await fail(client, 3);
    await askPlaces(client, W);
    await waitFor(() => expect(puts).toEqual([3]));
    expect(at(client)).toBe(3);
  });

  describe("in a work joined with another since", () => {
    const INTO = "0d5f6a7e-0000-4000-8000-000000000003";
    const D = "0d5f6a7e-0000-4000-8000-000000000004";
    const joined = (now: string) =>
      server.use(
        http.get(mockUrl("/works/{work_id}/chapters/{chapter_id}"), ({ params }) =>
          chapterNow(String(params.chapter_id), now),
        ),
      );

    // Whether or not the event was heard: the old IDs answer with what stayed.
    for (const heard of [true, false]) {
      const settle = (client: Client) => (heard ? joinedPlaces(client, W, INTO) : sendWaiting(client));
      const word = heard ? "told" : "not told";

      it(`(${word}) is sent if it's the newest, and isn't taken for marked unread`, async () => {
        for (const now of [C, D]) {
          puts = [];
          theirs = undefined;
          const client = open();
          await read(client, 4); // the server knew the chapter
          await fail(client);
          theirs = { ...place(6, H(-1)), chapter_id: now };
          joined(now);
          settle(client);
          await waitFor(() => expect(puts).toEqual([4, 9]));
          await waitFor(() => expect(lastPlace(client, now)?.page).toBe(9));
        }
      });

      it(`(${word}) gives way to a later place under the chapter's new ID`, async () => {
        const client = open();
        await fail(client, 4);
        theirs = { ...place(14, H(1)), chapter_id: D };
        joined(D);
        settle(client);
        await waitFor(() => expect(lastPlace(client, D)?.page).toBe(14));
        sendWaiting(client);
        await settled();
        expect(puts).toEqual([]);
      });
    }

    it("a saved place is still there under the old ID, not taken for marked unread", async () => {
      const client = open();
      await read(client, 9);
      theirs = { ...place(9, H(0)), chapter_id: D };
      joined(D);
      await askPlaces(client, W);
      expect(lastPlace(client, C)).toMatchObject({ page: 9, chapter_id: C });
      // Read on under the new ID, on another device.
      theirs = { ...place(12, H(1)), chapter_id: D };
      await askPlaces(client, W);
      expect(at(client)).toBe(12);
    });

    it("a chapter marked unread is looked up once, and stays unread", async () => {
      const client = open();
      await read(client, 9);
      theirs = undefined;
      const lookups: string[] = [];
      server.use(
        http.get(mockUrl("/works/{work_id}/chapters/{chapter_id}"), ({ params }) => {
          lookups.push(String(params.chapter_id));
          return chapterNow(String(params.chapter_id));
        }),
      );
      await askPlaces(client, W);
      await askPlaces(client, W);
      expect(lastPlace(client, C)).toMatchObject({ page: 0, completed: false });
      expect(lookups).toEqual([C]);
    });

    it("waits on while the chapter's new ID can't be asked for", async () => {
      theirs = place(2, H(-1));
      const client = open(theirs);
      await fail(client);
      theirs = undefined;
      server.use(http.get(mockUrl("/works/{work_id}/chapters/{chapter_id}"), () => HttpResponse.error()));
      await askPlaces(client, W);
      await settled();
      expect(at(client)).toBe(9);
      expect(puts).toEqual([]);
    });
  });

  describe("doesn't stay for good", () => {
    const GONE = ["/works/{work_id}/progress", "/works/{work_id}/chapters/{chapter_id}"] as const;
    it.each(GONE)("when %s says it's gone", async (path) => {
      const client = open();
      await fail(client);
      server.use(http.get(mockUrl(path), () => problem(404, "not_found", "Not found")));
      await askPlaces(client, W);
      expect(at(client)).toBeUndefined();
      asked = [];
      sendWaiting(client);
      await settled();
      expect([asked, puts]).toEqual([[], []]);
    });

    it.each([400, 403, 404, 422])("when the server refuses it with %i", async (status) => {
      const client = open();
      await fail(client);
      server.use(
        http.put(mockUrl("/chapters/{chapter_id}/progress"), () => problem(status, "refused", "Refused"), {
          once: true,
        }),
      );
      await askPlaces(client, W);
      await waitFor(() => expect(at(client)).toBeUndefined());
      sendWaiting(client);
      await settled();
      expect(puts).toEqual([]);
    });

    it("but does wait out what may pass: a session's end, a limit, a proxy's error page", async () => {
      const client = open();
      await fail(client);
      const passing = [
        () => problem(401, "unauthenticated", "Unauthenticated"),
        () => problem(429, "rate_limited", "Too many requests"),
        () => problem(503, "unavailable", "Unavailable"),
        () => new HttpResponse("404 page not found", { status: 404 }),
      ];
      for (const answer of passing) {
        for (const method of ["get", "put"] as const) {
          const path = method === "get" ? "/works/{work_id}/progress" : "/chapters/{chapter_id}/progress";
          server.use(http[method](mockUrl(path), answer, { once: true }));
          await askPlaces(client, W);
          await settled();
          expect(at(client)).toBe(9);
        }
      }
      sendWaiting(client);
      await waitFor(() => expect(puts).toEqual([9]));
    });

    it("after a week", async () => {
      const client = open();
      await fail(client);
      vi.useFakeTimers({ toFake: ["Date"], now: H(24 * 7 + 1) });
      sendWaiting(client);
      await settled();
      expect(puts).toEqual([]);
      expect(at(client)).toBeUndefined();
    });

    it("once fifty newer ones wait", async () => {
      const client = open();
      const chapter = (i: number) => `0d5f6a7e-0000-4000-9000-${String(i).padStart(12, "0")}`;
      const start = H(-1);
      online = false;
      for (let i = 0; i <= 50; i++) {
        vi.useFakeTimers({ toFake: ["Date"], now: start + i });
        notePlace(client, { ...list(), chapter: { id: chapter(i) } } as ChapterPages, 3);
        await savePlace(client, chapter(i));
      }
      expect(lastPlace(client, chapter(0))).toBeUndefined();
      expect(lastPlace(client, chapter(1))?.page).toBe(3);
      expect(lastPlace(client, chapter(50))?.page).toBe(3);
    });
  });
});

describe("somebody else at the same tab", () => {
  /** The open page learns that `user` signed in, and the next one is built for them. */
  function handOver(user: User) {
    signIn(user);
    expect(meetPerson(user.id, session.token)).toBe(false);
    forgetPage();
    return open();
  }

  /** The admin reads to page 10 with no save getting through; then the reader signs in. */
  async function readUnsavedThenLeave() {
    const client = open();
    online = false;
    await read(client, 10);
    online = true;
    return handOver(readerUser);
  }

  const aside = () => sessionStorage.getItem(`panelarr-waiting:${adminUser.id}`);

  it("what isn't saved is set aside, never sent for them, and saved when its owner is back", async () => {
    const reader = await readUnsavedThenLeave();
    expect(at(reader)).toBeUndefined();
    sendWaiting(reader);
    await askPlaces(reader, W);
    expect(puts).toEqual([]);
    expect(aside()).not.toBeNull();

    const admin = handOver(adminUser);
    expect(at(admin)).toBe(10);
    expect(aside()).toBeNull();
    sendWaiting(admin);
    await waitFor(() => expect(puts).toEqual([10]));
  });

  it("what is taken back is asked about first, however soon its owner is back", async () => {
    await readUnsavedThenLeave();
    theirs = place(3, Date.now() + 1000);
    const admin = handOver(adminUser);
    // The reader saves what it hasn't, moments after it was read.
    await savePlace(admin, C);
    await waitFor(() => expect(at(admin)).toBe(3));
    expect(puts).toEqual([]);
  });

  it("only what isn't saved is set aside", async () => {
    const client = open();
    await read(client, 5);
    handOver(readerUser);
    expect(aside()).toBeNull();

    const admin = handOver(adminUser);
    sendWaiting(admin);
    await settled();
    expect(puts).toEqual([5]);
  });

  /** The tab's storage fails for what is set aside, and works for the rest. */
  function refuse(method: "getItem" | "setItem") {
    const real = Storage.prototype[method] as (this: Storage, ...args: string[]) => string | null;
    return vi.spyOn(Storage.prototype, method).mockImplementation(function (this: Storage, ...args: string[]) {
      if (args[0]?.startsWith("panelarr-waiting:")) throw new DOMException("refused", "SecurityError");
      return real.apply(this, args) as never;
    });
  }

  it("storage that refuses the write doesn't stop the new page", async () => {
    refuse("setItem");
    const reader = await readUnsavedThenLeave();
    expect(thisPage.reload).toHaveBeenCalledTimes(1);
    expect(at(reader)).toBeUndefined();
  });

  it("storage that can't be read leaves the place out, and reading goes on", async () => {
    await readUnsavedThenLeave();
    refuse("getItem");
    const admin = handOver(adminUser);
    expect(at(admin)).toBeUndefined();
    await read(admin, 4);
    expect(puts).toEqual([4]);
  });

  it("what was set aside doesn't go over a place saved since", async () => {
    await readUnsavedThenLeave();
    theirs = place(3, Date.now() + 1000);
    const admin = handOver(adminUser);
    expect(at(admin)).toBe(10);
    await askPlaces(admin, W);
    expect(at(admin)).toBe(3);
    expect(puts).toEqual([]);
  });
});
