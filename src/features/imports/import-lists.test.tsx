// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { currentUser, db } from "@/mocks/db";
import { listTitle, receiveList, seedList, tickImports } from "@/mocks/imports";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { SpecValidator } from "@/test/spec-validator";
import { choiceBatches } from "./item-list";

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

async function apply() {
  await userEvent.click(await screen.findByRole("button", { name: "Apply import" }));
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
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

  it("answers several at once and keeps what the server refuses", async () => {
    const created = seedList(db(), adminId());
    const sent = vi.fn();
    server.events.on("request:start", ({ request }) => {
      if (request.url.endsWith("/items/resolve")) void request.clone().json().then(sent);
    });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const group = await screen.findByRole("group", { name: "Your answer for Pocket Knight" });
    await userEvent.click(within(group).getByRole("radio", { name: /Glass Sea/ }));
    const second = screen.getByRole("group", { name: "Your answer for Seventh Lighthouse" });
    await userEvent.click(within(second).getByRole("radio", { name: "Skip" }));
    expect(screen.getByText("2 answers picked")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save answers" }));
    expect(await screen.findByText("Chose 1 title, skipped 1.")).toBeInTheDocument();
    expect(sent).toHaveBeenCalledWith({
      choices: [
        { idx: 1, entry_id: "ent_1014" },
        { idx: 6, skip: true },
      ],
    });
    await waitFor(() => expect(screen.queryByText("2 answers picked")).not.toBeInTheDocument());

    server.use(
      http.post(mockUrl("/me/imports/{id}/items/resolve"), () =>
        HttpResponse.json({
          results: [{ idx: 11, status: "refused", code: "not_allowed", message: "your account may not add works" }],
          resolved: 0,
          skipped: 0,
          refused: 1,
        }),
      ),
    );
    const [third] = await screen.findAllByRole("group", { name: /Your answer for/ });
    if (!third) throw new Error("nothing left to answer");
    await userEvent.click(within(third).getByRole("radio", { name: /Paper Kites/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save answers" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("your account may not add works");
    expect(screen.getByText("1 answer picked")).toBeInTheDocument();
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
