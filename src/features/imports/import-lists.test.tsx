// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeAll, describe, expect, it } from "vitest";
import { CATALOG } from "@/mocks/catalog";
import { currentUser, db } from "@/mocks/db";
import { listTitle, receiveList, seedList, tickImports } from "@/mocks/imports";
import { mockUrl, problem } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { SpecValidator } from "@/test/spec-validator";
import { choiceBatches } from "./answers";
import type { OutcomeTab } from "./imports-search";

// Lists of titles on the import page: the upload, a draft, the hints and questions on each
// title, answering several at once, waiting reading, and long lists.

const adminId = () => db().users.find((u) => u.role === "admin")?.id as string;

/** Runs the mock's background work until no import is running. */
function finish() {
  act(() => {
    for (let i = 0; i < 20; i++) tickImports(db());
  });
}

const titles = () => screen.findByRole("list", { name: "Titles" });
const state = () => screen.getByTestId("import-state");
const tab = (name: RegExp) => screen.findByRole("tab", { name });

const stored = (idx: number) => db().imports[0]?.items[idx];
const rowOf = (title: string) =>
  within(screen.getByRole("list", { name: "Titles" }))
    .getAllByRole("listitem")
    .find((li) => li.querySelector("p")?.textContent?.startsWith(title)) as HTMLElement;

function chosenElsewhere(idx: number) {
  const item = stored(idx);
  if (item) Object.assign(item, { outcome: "ready", entry_id: `ent_${1000 + idx}` });
}

/** Whether the browser would be asked before a reload. */
function warnsBeforeReload(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

async function goTo(router: Awaited<ReturnType<typeof renderApp>>["router"], importId: string, outcome: OutcomeTab) {
  await act(() => router.navigate({ to: "/settings/imports/$importId", params: { importId }, search: { outcome } }));
}

async function apply() {
  await userEvent.click(await screen.findByRole("button", { name: "Apply import" }));
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(
    await within(dialog)
      .findByText(/into your library with/)
      .then(() => within(dialog).getByRole("button", { name: "Apply" })),
  );
  await screen.findByText(/Importing titles/);
  finish();
  await waitFor(() => expect(state()).toHaveTextContent("Imported"));
}

/** jsdom's files lose their bytes on the way through Node's fetch, so the test hands the text over. */
async function uploadList(content: string) {
  server.use(
    http.post(mockUrl("/me/imports/lists/upload"), () => {
      const user = currentUser();
      if (!user) throw new Error("no user");
      return receiveList(user, content);
    }),
  );
  const file = new File([content], "list.json", { type: "application/json" });
  await userEvent.upload(await screen.findByLabelText("List file"), file);
}

describe("the mock list", () => {
  let validator: SpecValidator;
  beforeAll(async () => {
    validator = await SpecValidator.load();
  });

  it("matches the spec", async () => {
    seedList(db(), adminId(), { count: 12 });
    const validate = validator.schema("ImportItem");
    for (const item of db().imports[0]?.items ?? []) {
      validate(item);
      expect(validate.errors ?? []).toEqual([]);
    }
  });
});

describe("uploading a list", () => {
  it("opens the new import, which never speaks of a backup", async () => {
    await renderApp("/settings?tab=import");
    await uploadList(JSON.stringify({ name: "Shelf", items: [listTitle(0), listTitle(1)] }));
    expect(await screen.findByRole("heading", { name: "Shelf" })).toBeInTheDocument();
    expect(screen.getByText(/List · From a file/)).toBeInTheDocument();
    expect(screen.getByText("Matching titles: 0 of 2")).toBeInTheDocument();
    finish();
    await titles();
    expect(screen.queryByRole("tab", { name: /Source missing/ })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).not.toHaveTextContent(/backup/i);
  });

  it("says what is wrong with a file the server refuses", async () => {
    await renderApp("/settings?tab=import");
    await uploadList(JSON.stringify({ items: [{ ref: "1" }] }));
    expect(await screen.findByText("That list can't be imported")).toBeInTheDocument();
    expect(screen.getByText("items.0.title")).toBeInTheDocument();
  });
});

describe("a draft", () => {
  it("shows what it holds and is previewed", async () => {
    const draft = seedList(db(), adminId(), { count: 3, draft: true });
    await renderApp(`/settings/imports/${draft.id}`);
    expect(await screen.findByText("This list is still a draft with 3 titles.")).toBeInTheDocument();
    expect(state()).toHaveTextContent("Draft");
    expect(screen.getByText(/List · From an assistant/)).toBeInTheDocument();
    expect(within(await titles()).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Preview list" }));
    await screen.findByText("Matching titles: 0 of 3");
    finish();
    await waitFor(() => expect(state()).toHaveTextContent("Ready to review"));
  });
});

describe("a list's titles", () => {
  it("shows the hints, the question and a number that is too high", async () => {
    const created = seedList(db(), adminId());
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    const list = await titles();
    const first = within(list).getAllByRole("listitem")[0] as HTMLElement;
    expect(first).toHaveTextContent("Mina Kurosawa · 2005 · Manhwa");
    expect(first).toHaveTextContent("Also: Harbor Lights (alternative)");
    expect(first).toHaveTextContent("IDs: anilist 9000");
    expect(first).toHaveTextContent(/Read up to 45 · chapters found up to 40 · last read/);
    expect(first).toHaveTextContent("Read up to 45, but the highest chapter found is 40: check the number.");

    await act(() =>
      router.navigate({
        to: "/settings/imports/$importId",
        params: { importId: created.id },
        search: { outcome: "needs_choice" },
      }),
    );
    expect((await screen.findAllByText("two works have this title: choose one")).length).toBeGreaterThan(0);
    const group = screen.getByRole("group", { name: "Your answer for Pocket Knight" });
    expect(
      within(group).getByRole("radio", { name: /Paper Kites Over Harbor Town.*Yuna Seo · 2015 · Manga/ }),
    ).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: /Glass Sea.*2012 · Manhwa.*In library/ })).toBeInTheDocument();
  });

  it("saves each answer as it is picked, and another tab or a second thought loses nothing", async () => {
    const created = seedList(db(), adminId());
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    await userEvent.click(within(group).getByRole("radio", { name: /Paper Kites/ }));
    await within(rowOf("Pocket Knight")).findByText("Saved");
    expect(stored(1)).toMatchObject({ outcome: "ready", entry_id: "ent_1003" });
    // The row stays to be looked at: another pick replaces the saved one.
    await userEvent.click(within(group).getByRole("radio", { name: /Glass Sea/ }));
    await waitFor(() => expect(stored(1)?.entry_id).toBe("ent_1014"));
    expect(within(group).queryByRole("radio", { name: "Decide later" })).not.toBeInTheDocument();
    const second = screen.getByRole("group", { name: "Your answer for Seventh Lighthouse" });
    await userEvent.click(within(second).getByRole("radio", { name: "Skip" }));
    await waitFor(() => expect(stored(6)?.result).toBe("skipped"));
    expect(screen.queryByRole("region", { name: "Your answers" })).not.toBeInTheDocument();

    await goTo(router, created.id, "ready");
    await goTo(router, created.id, "needs_choice");
    await screen.findByRole("group", { name: "Your answer for Ash Garden" });
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Your answer for Pocket Knight" })).not.toBeInTheDocument(),
    );
    expect(warnsBeforeReload()).toBe(false);
  });

  it("keeps a refused answer, shows why on every tab, and warns before it's lost", async () => {
    const created = seedList(db(), adminId());
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "No",
            status: 422,
            code: "not_allowed",
            detail: "your account may not add works",
          },
          { status: 422, headers: { "Content-Type": "application/problem+json" } },
        ),
      ),
    );
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    await userEvent.click(within(group).getByRole("radio", { name: /Glass Sea/ }));
    const bar = await screen.findByRole("region", { name: "Your answers" });
    expect(bar).toHaveTextContent("1 answer couldn't be saved");
    expect(bar).toHaveTextContent("Pocket Knight: your account may not add works");
    expect(warnsBeforeReload()).toBe(true);

    await goTo(router, created.id, "ready");
    expect(screen.getByRole("region", { name: "Your answers" })).toHaveTextContent("Pocket Knight");
    // Leaving the import asks first, and coming back still has the answer.
    act(() => void router.navigate({ to: "/settings", search: { tab: "import" } }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("1 answer of this import isn't saved");
    await userEvent.click(within(question).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    expect(warnsBeforeReload()).toBe(true);
    await goTo(router, created.id, "needs_choice");
    const again = await screen.findByRole("region", { name: "Your answers" });
    await userEvent.click(within(again).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("region", { name: "Your answers" })).not.toBeInTheDocument();
    expect(warnsBeforeReload()).toBe(false);
  });

  it("shows which work a ready title goes to, and lets it be changed or left out", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    await titles();
    const row = () => rowOf("Harbor Lights");
    const work = CATALOG.find((e) => e.id === "ent_1000");
    if (!work) throw new Error("no entry");
    expect(await within(row()).findByRole("link", { name: work.title })).toBeInTheDocument();
    expect(row()).toHaveTextContent(`Goes to ${work.title}`);
    expect(row()).toHaveTextContent(String(work.year));

    await userEvent.click(within(row()).getByRole("button", { name: "Don't import Harbor Lights" }));
    await within(row()).findByText("Saved");
    expect(stored(0)?.result).toBe("skipped");
    expect(row()).toHaveTextContent("Was going to");
    await userEvent.click(within(row()).getByRole("button", { name: "Import Harbor Lights after all" }));
    await waitFor(() => expect(stored(0)?.result).toBeUndefined());

    await userEvent.click(within(row()).getByRole("button", { name: "Change the work for Harbor Lights" }));
    const dialog = await screen.findByRole("dialog");
    const other = await within(dialog).findByRole("searchbox");
    await userEvent.clear(other);
    await userEvent.type(other, "Glass Sea");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose Glass Sea" }));
    await waitFor(() => expect(stored(0)?.entry_id).toBe(CATALOG.find((e) => e.title === "Glass Sea")?.id));
  });

  it("lets a title that goes to a series without metadata be given another work", async () => {
    const created = seedList(db(), adminId());
    const item = stored(0);
    if (!item) throw new Error("no title");
    // As the server has it: a work, and no catalogue entry.
    delete item.entry_id;
    item.work_id = "0f3c5d2e-7a10-4b6c-9d1e-200000000000";
    item.outcome = "in_library";
    await renderApp(`/settings/imports/${created.id}?outcome=in_library`);
    await titles();
    const row = () => rowOf("Harbor Lights");
    expect(row()).toHaveTextContent("your series without metadata");

    await userEvent.click(within(row()).getByRole("button", { name: "Change the work for Harbor Lights" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Skip this title" })).toBeInTheDocument();
    const other = await within(dialog).findByRole("searchbox");
    await userEvent.clear(other);
    await userEvent.type(other, "Glass Sea");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose Glass Sea" }));
    await waitFor(() => expect(stored(0)?.entry_id).toBe(CATALOG.find((e) => e.title === "Glass Sea")?.id));
    expect(stored(0)?.result).toBeUndefined();
    expect(screen.queryByText(/can't be changed/)).not.toBeInTheDocument();
  });

  it("leaves a series without metadata as it was when another work is refused", async () => {
    const created = seedList(db(), adminId());
    const item = stored(0);
    if (!item) throw new Error("no title");
    delete item.entry_id;
    item.work_id = "0f3c5d2e-7a10-4b6c-9d1e-200000000000";
    item.outcome = "in_library";
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), async ({ request }) => {
        const body = (await request.clone().json()) as { entry_id?: string };
        return body.entry_id ? problem(422, "not_allowed", "No", "your account may not add works") : undefined;
      }),
    );
    await renderApp(`/settings/imports/${created.id}?outcome=in_library`);
    await titles();
    await userEvent.click(
      within(rowOf("Harbor Lights")).getByRole("button", { name: "Change the work for Harbor Lights" }),
    );
    const dialog = await screen.findByRole("dialog");
    const other = await within(dialog).findByRole("searchbox");
    await userEvent.clear(other);
    await userEvent.type(other, "Glass Sea");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose Glass Sea" }));
    await within(dialog).findByText("your account may not add works");
    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(stored(0)?.result).toBeUndefined();
    expect(rowOf("Harbor Lights")).toHaveTextContent("Goes to your series without metadata");
    expect(within(rowOf("Harbor Lights")).getByRole("link", { name: "your series without metadata" })).toBeVisible();
  });

  it("says after apply that saving adds works, and adds none before", async () => {
    const created = seedList(db(), adminId());
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await apply();
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    await userEvent.click(within(group).getByRole("radio", { name: /Paper Kites/ }));
    const second = screen.getByRole("group", { name: "Your answer for Seventh Lighthouse" });
    await userEvent.click(within(second).getByRole("radio", { name: "Skip" }));
    const bar = screen.getByRole("region", { name: "Your answers" });
    expect(bar).toHaveTextContent("saving brings 1 title into your library at once, with no undo");
    expect(bar).toHaveTextContent("2 answers not saved yet");
    expect(stored(1)?.result).toBeUndefined();
    expect(warnsBeforeReload()).toBe(true);

    await goTo(router, created.id, "not_found");
    await userEvent.click(await screen.findByRole("button", { name: "Match again" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("2 answers aren't saved");
    await userEvent.click(within(question).getByRole("button", { name: "Not yet" }));
    expect(state()).toHaveTextContent("Imported");

    await userEvent.click(screen.getByRole("button", { name: "Add 1 title to library" }));
    expect(await screen.findByText("Imported 1 title into your library, skipped 1.")).toBeInTheDocument();
    expect(stored(1)?.result).toBe("applied");
    expect(warnsBeforeReload()).toBe(false);
  });

  it("sends at most 100 answers in a call", () => {
    const chosen = Array.from({ length: 205 }, (_, idx): [number, { entryId?: string }] => [idx, {}]);
    expect(choiceBatches(chosen).map((batch) => batch.length)).toEqual([100, 100, 5]);
    expect(choiceBatches([[7, { entryId: "e" }]])).toEqual([[{ idx: 7, entry_id: "e" }]]);
  });

  it("builds one page of a long list at a time", async () => {
    const created = seedList(db(), adminId(), { count: 5000 });
    await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    expect(within(await titles()).getAllByRole("listitem")).toHaveLength(25);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText(/^26–50 of /)).toBeInTheDocument();
    expect(within(await titles()).getAllByRole("listitem")).toHaveLength(25);
  });

  it("matches the titles not found once more", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=not_found`);
    await userEvent.click(await screen.findByRole("button", { name: "Match again" }));
    await screen.findByRole("progressbar", { name: "Matching titles" });
    finish();
    await waitFor(async () => expect(await tab(/Not found/)).toHaveTextContent("Not found0"));
  });

  it("can only skip until a stopped preview ran again", async () => {
    const created = seedList(db(), adminId());
    const found = db().imports[0];
    if (!found) throw new Error("no import");
    found.previewed = false;
    found.import.state = "cancelled";
    found.import.progress = { done: 7, total: 12 };
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    expect(await screen.findByText("Matching stopped with 5 titles left.")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Skip Pocket Knight" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Match again" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Choose the work for Pocket Knight" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Choose Glass Sea" }));
    expect(await within(dialog).findByText("Matching isn't finished")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "Preview again" }));
    finish();
    await waitFor(() => expect(state()).toHaveTextContent("Ready to review"));
  });

  it("counts what apply brings in, whatever was skipped before", async () => {
    const created = seedList(db(), adminId());
    const skipped = db().imports[0]?.items[1];
    if (skipped) skipped.result = "skipped";
    await renderApp(`/settings/imports/${created.id}`);
    expect(await screen.findByText("Apply this import to bring 8 titles into your library.")).toBeInTheDocument();
  });

  it("asks with the numbers of now, and applies only what it showed", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}`);
    await screen.findByText("Apply this import to bring 8 titles into your library.");
    // An assistant chooses, which no event announces.
    chosenElsewhere(1);
    await userEvent.click(screen.getByRole("button", { name: "Apply import" }));
    const question = await screen.findByRole("alertdialog");
    await within(question).findByText(/9 titles go into your library/);

    chosenElsewhere(6);
    await userEvent.click(within(question).getByRole("button", { name: "Apply" }));
    await within(question).findByText(/10 titles go into your library/);
    expect(question).toHaveTextContent("The import changed while you were looking");
    expect(db().imports[0]?.import.state).toBe("preview");
    await userEvent.click(within(question).getByRole("button", { name: "Apply" }));
    await screen.findByText(/Importing titles/);
  });

  it("shows the server's refusal of an import changed at the last moment, and doesn't retry", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Apply import" }));
    const question = await screen.findByRole("alertdialog");
    await within(question).findByText(/8 titles go into your library/);
    // Changed between the question's last read and the answer.
    chosenElsewhere(1);
    await userEvent.click(within(question).getByRole("button", { name: "Apply" }));
    await within(question).findByText(/9 titles go into your library/);
    expect(question).toHaveTextContent("The import changed while you were looking");
    expect(db().imports[0]?.import.state).toBe("preview");
  });

  it("applies only what is new after matching again", async () => {
    const created = seedList(db(), adminId());
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=not_found`);
    await apply();
    await goTo(router, created.id, "not_found");
    await userEvent.click(await screen.findByRole("button", { name: "Match again" }));
    await screen.findByRole("progressbar", { name: "Matching titles" });
    finish();
    expect(await screen.findByText("Apply this import to bring 1 title into your library.")).toBeInTheDocument();
  });

  it("applies, shows what was added and waits, and says what deleting gives up", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    await apply();
    expect((await screen.findAllByText("Added to library")).length).toBeGreaterThan(0);
    expect(screen.getByText(/titles? with reading that still waits/)).toBeInTheDocument();
    expect(screen.getByText("2 chapter dates left out")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/\d+ titles? still (has|have) reading waiting for chapters, which is given up/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText(/Waiting reading of \d+ titles? was given up/)).toBeInTheDocument();
  });
});

/** A save the server takes (or never gets) while the page hears nothing back. */
function loseReply(taken?: () => void) {
  server.use(
    http.post(
      mockUrl("/me/imports/{id}/items/{idx}/resolve"),
      () => {
        taken?.();
        return HttpResponse.error();
      },
      { once: true },
    ),
  );
}

const takes = (idx: number, what: object) => () => void Object.assign(stored(idx) as object, what);

describe("a save without an answer", () => {
  async function choosing() {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    const pick = (name: RegExp | string) => userEvent.click(within(group).getByRole("radio", { name }));
    return { pick, row: () => rowOf("Pocket Knight") };
  }

  it("shows what the server saved, and saves the next pick on top", async () => {
    const { pick, row } = await choosing();
    loseReply(takes(1, { outcome: "ready", entry_id: "ent_1003" }));
    await pick(/Paper Kites/);
    await within(row()).findByText("Saved");
    await pick(/Glass Sea/);
    await waitFor(() => expect(stored(1)?.entry_id).toBe("ent_1014"));
    await within(row()).findByText("Saved");
  });

  it("says a pick the server never got isn't saved, and saves the next one", async () => {
    const { pick, row } = await choosing();
    loseReply();
    await pick(/Paper Kites/);
    expect(await within(row()).findByText(/^Not saved:/)).toBeInTheDocument();
    expect(stored(1)?.entry_id).toBeUndefined();
    await pick(/Glass Sea/);
    await within(row()).findByText("Saved");
    expect(stored(1)?.entry_id).toBe("ent_1014");
  });

  for (const [when, taken] of [
    ["after", true],
    ["before", false],
  ] as const) {
    it(`says it can't tell when reading fails too, reply lost ${when} saving`, async () => {
      const { pick, row } = await choosing();
      let offline = true;
      server.use(http.get(mockUrl("/me/imports/{id}/items"), () => (offline ? HttpResponse.error() : undefined)));
      loseReply(taken ? takes(1, { outcome: "ready", entry_id: "ent_1003" }) : undefined);
      await pick(/Paper Kites/);
      expect(await within(row()).findByText(/^Couldn't tell whether it was saved/)).toBeInTheDocument();
      expect(within(row()).queryByRole("radio", { name: "Decide later" })).not.toBeInTheDocument();

      // The apply question doesn't claim to know either.
      await userEvent.click(screen.getByRole("button", { name: "Apply import" }));
      const question = await screen.findByRole("alertdialog");
      await within(question).findByText(/1 answer may or may not be saved/);
      expect(question).not.toHaveTextContent("won't be part of this");
      await userEvent.click(within(question).getByRole("button", { name: "Not yet" }));

      // Discarding doesn't make it known.
      await userEvent.click(screen.getByRole("button", { name: "Discard" }));
      await userEvent.click(screen.getByRole("button", { name: "Apply import" }));
      await within(await screen.findByRole("alertdialog")).findByText(/1 answer may or may not be saved/);
      await userEvent.click(screen.getByRole("button", { name: "Not yet" }));

      offline = false;
      await pick(/Glass Sea/);
      await within(row()).findByText("Saved");
      expect(stored(1)?.entry_id).toBe("ent_1014");
    });
  }

  it("reads again when the apply question opens, and says what is true", async () => {
    const { pick, row } = await choosing();
    let offline = true;
    server.use(http.get(mockUrl("/me/imports/{id}/items"), () => (offline ? HttpResponse.error() : undefined)));
    loseReply(takes(1, { outcome: "ready", entry_id: "ent_1003" }));
    await pick(/Paper Kites/);
    await within(row()).findByText(/^Couldn't tell/);
    offline = false;
    const onScreen = row();
    await userEvent.click(screen.getByRole("button", { name: "Apply import" }));
    const question = await screen.findByRole("alertdialog");
    await within(question).findByText(/9 titles go into your library/);
    await within(onScreen).findByText("Saved");
    expect(question).not.toHaveTextContent(/saved/);
  });

  it("follows the server for a title left out, and one imported after all", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    await titles();
    const row = () => rowOf("Harbor Lights");
    loseReply(takes(0, { result: "skipped" }));
    await userEvent.click(within(row()).getByRole("button", { name: "Don't import Harbor Lights" }));
    await within(row()).findByText("Saved");
    expect(row()).toHaveTextContent("Was going to");

    loseReply(takes(0, { result: undefined }));
    await userEvent.click(within(row()).getByRole("button", { name: "Import Harbor Lights after all" }));
    await within(row()).findByText("Saved");
    expect(row()).toHaveTextContent("Goes to");
    expect(row()).not.toHaveTextContent("Skipped");
  });

  for (const [when, taken] of [
    ["after", true],
    ["before", false],
  ] as const) {
    it(`lets the dialog's change go on, reply lost ${when} saving`, async () => {
      const created = seedList(db(), adminId());
      await renderApp(`/settings/imports/${created.id}?outcome=ready`);
      await titles();
      let lose = true;
      server.use(
        http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), async ({ request }) => {
          const body = (await request.clone().json()) as { entry_id?: string };
          if (!lose || !body.entry_id) return undefined;
          lose = false;
          if (taken) Object.assign(stored(0) as object, { result: undefined, entry_id: body.entry_id });
          return HttpResponse.error();
        }),
      );
      await userEvent.click(within(rowOf("Harbor Lights")).getByRole("button", { name: /^Change the work/ }));
      const dialog = await screen.findByRole("dialog");
      const search = await within(dialog).findByRole("searchbox");
      await userEvent.clear(search);
      await userEvent.type(search, "Glass Sea");
      await userEvent.click(await within(dialog).findByRole("button", { name: "Choose Glass Sea" }));
      const glass = CATALOG.find((e) => e.title === "Glass Sea")?.id;
      if (taken) await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      else {
        // The work it had is put back.
        await within(dialog).findByRole("alert");
        expect(stored(0)).toMatchObject({ entry_id: "ent_1000" });
        expect(stored(0)?.result).toBeUndefined();
      }
      expect(stored(0)?.entry_id).toBe(taken ? glass : "ent_1000");
    });
  }

  for (const [when, taken] of [
    ["after", true],
    ["before", false],
  ] as const) {
    it(`counts a batch after apply as it went, reply lost ${when} saving`, async () => {
      const created = seedList(db(), adminId());
      await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
      await apply();
      const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
      await userEvent.click(within(group).getByRole("radio", { name: /Paper Kites/ }));
      server.use(
        http.post(
          mockUrl("/me/imports/{id}/items/resolve"),
          () => {
            if (taken) takes(1, { outcome: "ready", entry_id: "ent_1003", result: "applied" })();
            return HttpResponse.error();
          },
          { once: true },
        ),
      );
      await userEvent.click(screen.getByRole("button", { name: "Add 1 title to library" }));
      if (taken) {
        expect(await screen.findByText("Imported 1 title into your library.")).toBeInTheDocument();
        expect(screen.queryByRole("region", { name: "Your answers" })).not.toBeInTheDocument();
      } else {
        const bar = screen.getByRole("region", { name: "Your answers" });
        await waitFor(() => expect(bar).toHaveTextContent("1 answer couldn't be saved"));
        await userEvent.click(within(bar).getByRole("button", { name: "Try again" }));
        await userEvent.click(await within(bar).findByRole("button", { name: "Add 1 title to library" }));
        await waitFor(() => expect(stored(1)?.result).toBe("applied"));
      }
    });
  }
});

describe("answers and the row they are on", () => {
  it("offers no change while the row is saving", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=ready`);
    await titles();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), async () => {
        await held;
        return undefined;
      }),
    );
    const change = () => within(rowOf("Harbor Lights")).getByRole("button", { name: /^Change the work/ });
    await userEvent.click(within(rowOf("Harbor Lights")).getByRole("button", { name: "Don't import Harbor Lights" }));
    expect(change()).toBeDisabled();
    release();
    await within(rowOf("Harbor Lights")).findByText("Saved");
    expect(change()).toBeEnabled();
  });

  it("asks before signing out with answers that aren't saved", async () => {
    const created = seedList(db(), adminId());
    const { router } = await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await apply();
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    await userEvent.click(within(group).getByRole("radio", { name: /Paper Kites/ }));
    act(() => void router.navigate({ to: "/more" }));
    // Leaving the import asks too.
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave" }));
    await userEvent.click(await within(screen.getByRole("main")).findByRole("button", { name: "Sign out" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("1 answer of your imports isn't saved");
    await userEvent.click(within(question).getByRole("button", { name: "Stay signed in" }));
    expect(router.state.location.pathname).toBe("/more");

    await userEvent.click(within(screen.getByRole("main")).getByRole("button", { name: "Sign out" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  });
});
