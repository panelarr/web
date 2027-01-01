// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import type { components } from "@/api/schema.gen";
import { unifiedChapters } from "@/mocks/chapters";
import { db, type MockLibraryView, newId } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl } from "@/mocks/op";
import { DEFAULT_UPDATE_SETTINGS } from "@/mocks/update-runs";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { TYPING_PAUSE_MS } from "./expressions";
import { fromDefinition, toDefinition, viewLibrary } from "./library-view";
import { SAVE_DELAY_MS } from "./use-library-views";

type Definition = components["schemas"]["LibraryViewDefinition"];

const STARTED = "started && unread > 0";

const me = () => {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  return user;
};
const workId = (title: string) => db().works.find((w) => w.title === title)?.id ?? "";

/** Marks the first chapter of a work read. */
function read(title: string) {
  const user = me();
  const [first] = unifiedChapters(db(), workId(title), user.id).map((c) => c.chapter);
  if (!first) throw new Error("no chapter");
  db().progress[user.id] = {
    ...db().progress[user.id],
    [first.id]: { chapter_id: first.id, page: 0, completed: true, updated_at: new Date().toISOString() },
  };
  return first;
}

function view(name: string, definition: Definition = {}): MockLibraryView {
  const views = db().libraryViews;
  const made = {
    user_id: me().id,
    id: newId(),
    name,
    position: views.length,
    default: views.length === 0,
    definition,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  views.push(made);
  return made;
}
const definitionOf = (name: string) => db().libraryViews.find((v) => v.name === name)?.definition;

const titles = () =>
  screen
    .queryAllByRole("link")
    .filter((link) => link.getAttribute("href")?.startsWith("/works/"))
    .flatMap((link) => link.querySelector("p")?.textContent ?? []);

const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function openSheet() {
  await userEvent.click(await screen.findByRole("button", { name: /^Filter, sort and display/ }));
  return screen.findByRole("dialog");
}
const field = (dialog: HTMLElement) =>
  within(dialog).getByRole("textbox", { name: "Show only works for which this is true" });
const type = async (box: HTMLElement, text: string) => {
  await userEvent.clear(box);
  // [ and { are commands to userEvent.type.
  await userEvent.type(box, text.replace(/[[{]/g, "$&$&"));
};

beforeEach(() => {
  for (const source of db().sources) source.health = { status: "ok" };
  for (const id of ["ent_1000", "ent_1001", "ent_1002"]) addToLibrary(me(), id);
  tickMatching(db());
  read("The Lantern Keeper");
});

describe("a view with a condition", () => {
  it("shows only what the server says matches, and the condition can be removed", async () => {
    view("Reading", { expression: STARTED });
    await renderApp("/");
    await waitFor(() => expect(titles()).toEqual(["The Lantern Keeper"]));
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    expect(screen.getByText(STARTED)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Remove condition" }));
    await waitFor(() => expect(titles()).toHaveLength(3));
    await waitFor(() => expect(definitionOf("Reading")).not.toHaveProperty("expression"), { timeout: 3000 });
    expect(screen.queryByText(STARTED)).not.toBeInTheDocument();
    // The text is still there, to use again.
    const dialog = await openSheet();
    expect(field(dialog)).toHaveValue(STARTED);
  });

  it("shows the new result after reading, without a reload", async () => {
    view("Reading", { expression: STARTED });
    await renderApp("/");
    await waitFor(() => expect(titles()).toEqual(["The Lantern Keeper"]));
    const chapter = read("Iron Garden");
    emit("progress.synced", { work_id: workId("Iron Garden"), chapter_id: chapter.id, page: 0, completed: true });
    await waitFor(() => expect(titles()).toEqual(["Iron Garden", "The Lantern Keeper"]));
  });

  it("keeps it when another filter changes, without sending it again", async () => {
    view("Reading", { expression: STARTED });
    const sent: Definition[] = [];
    server.events.on("request:start", ({ request }) => {
      if (request.method !== "PATCH") return;
      void request
        .clone()
        .json()
        .then((body: { definition: Definition }) => sent.push(body.definition));
    });
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(1));
    const dialog = await openSheet();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /^Unread/ }));
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: SAVE_DELAY_MS + 3000 });
    expect(sent[0]).not.toHaveProperty("expression");
    await waitFor(() =>
      expect(definitionOf("Reading")).toMatchObject({ expression: STARTED, filters: { unread: "include" } }),
    );
  });

  it("copies the condition with the view", async () => {
    view("Reading", { expression: STARTED });
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(1));
    await userEvent.click(within(screen.getByRole("heading", { level: 1 })).getByRole("button", { name: "Reading" }));
    await userEvent.click(await screen.findByRole("button", { name: "Edit views…" }));
    await userEvent.click(await screen.findByRole("button", { name: "More for Reading" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(definitionOf("Reading copy")).toMatchObject({ expression: STARTED }));
  });

  it("shows why a saved one no longer works, and the works all the same", async () => {
    view("Reading", { expression: "unred > 0" });
    await renderApp("/");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This condition can't be used, so it isn't applied: unknown name unred",
    );
    await waitFor(() => expect(titles()).toHaveLength(3));
    await userEvent.click(screen.getByRole("button", { name: "Edit condition" }));
    const dialog = await screen.findByRole("dialog");
    expect(field(dialog)).toHaveValue("unred > 0");
    expect(await within(dialog).findByText(/At character 1:/)).toBeInTheDocument();
  });

  it("waits as long as a busy server says", async () => {
    view("Reading", { expression: STARTED });
    let asked = 0;
    server.use(
      http.post(mockUrl("/library/matches"), () => {
        asked++;
        if (asked > 1) return HttpResponse.json({ work_ids: [workId("Iron Garden")] });
        return HttpResponse.json(
          { type: "about:blank", title: "Busy", status: 429, code: "busy" },
          { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "1" } },
        );
      }),
    );
    await renderApp("/");
    await waitFor(() => expect(titles()).toEqual(["Iron Garden"]));
    expect(asked).toBe(2);
  });
});

describe("writing a condition", () => {
  it("marks a mistake, keeps the text and saves only what works", async () => {
    view("Reading", { expression: STARTED });
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(1));
    let dialog = await openSheet();
    // The view has one, so its part is open.
    await type(field(dialog), "unread = 0");
    expect(await within(dialog).findByText("At character 8: use == to compare")).toBeInTheDocument();
    expect(field(dialog)).toHaveAttribute("aria-invalid", "true");
    const use = within(dialog).getByRole("button", { name: "Use this condition" });
    expect(use).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(use);
    await pause(SAVE_DELAY_MS + 100);
    expect(definitionOf("Reading")).toMatchObject({ expression: STARTED });

    // Closing and opening again loses nothing.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    dialog = await openSheet();
    expect(field(dialog)).toHaveValue("unread = 0");

    await type(field(dialog), "!started");
    expect(await within(dialog).findByText("2 of 3 works match.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Use this condition" }));
    await waitFor(() => expect(definitionOf("Reading")).toMatchObject({ expression: "!started" }), {
      timeout: 3000,
    });
  });

  it("asks once typing pauses, and puts back what an example replaced", async () => {
    view("Reading");
    const asked: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (!request.url.endsWith("/library/matches")) return;
      void request
        .clone()
        .json()
        .then((body: { expression: string }) => asked.push(body.expression));
    });
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(3));
    const dialog = await openSheet();
    await userEvent.click(await within(dialog).findByText("Advanced: a condition"));
    await type(field(dialog), "unread > 0");
    await pause(TYPING_PAUSE_MS + 100);
    // The probe for a server that knows conditions, then the finished text.
    expect(asked).toEqual(["", "unread > 0"]);

    await userEvent.click(within(dialog).getByRole("button", { name: /^Leave out what I'm caught up with/ }));
    expect(field(dialog)).toHaveValue("!(unread == 0 && started)");
    await userEvent.click(within(dialog).getByRole("button", { name: "Put back what I had" }));
    expect(field(dialog)).toHaveValue("unread > 0");
  });

  it("isn't offered by a server without expressions", async () => {
    view("Reading");
    let probed = false;
    server.use(
      http.post(mockUrl("/library/matches"), () => {
        probed = true;
        return new HttpResponse(null, { status: 405 });
      }),
    );
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(3));
    const dialog = await openSheet();
    await waitFor(() => expect(probed).toBe(true));
    await pause(50);
    expect(within(dialog).queryByText(/Advanced/)).not.toBeInTheDocument();
  });
});

describe("the condition of the update of what's being read", () => {
  const settings = () => db().updates.settings ?? DEFAULT_UPDATE_SETTINGS;
  const box = () => screen.findByRole("textbox", { name: "Must be true as well" });
  const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));
  const store = (expression: string, error?: { message: string; position?: number }) => {
    db().updates.settings = {
      ...DEFAULT_UPDATE_SETTINGS,
      conditions: { ...DEFAULT_UPDATE_SETTINGS.conditions, expression },
      ...(error ? { expression_error: error } : {}),
    };
  };

  it("is tried, saved, kept by other changes and removed", async () => {
    await renderApp("/admin/schedule");
    await userEvent.click(await screen.findByText("Advanced: a condition"));
    expect(screen.getByText(/looks at everybody's reading/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Conditions in updates/ })).toHaveAttribute(
      "href",
      expect.stringContaining("docs/expressions.md"),
    );
    await type(await box(), "unread <");
    await screen.findByText(/something is missing/);
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
    await type(await box(), "unread < 50");
    await screen.findByText(/in your own library match/);
    await save();
    await waitFor(() => expect(settings().conditions.expression).toBe("unread < 50"));

    // Saving something else leaves it out, which keeps it.
    const sent: Array<Record<string, unknown>> = [];
    server.events.on("request:start", ({ request }) => {
      if (request.method !== "PUT") return;
      void request
        .clone()
        .json()
        .then((body: { conditions: Record<string, unknown> }) => sent.push(body.conditions));
    });
    await userEvent.click(screen.getByRole("checkbox", { name: "Also automatic downloads" }));
    await save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("expression");
    expect(settings().conditions.expression).toBe("unread < 50");

    await userEvent.click(screen.getByRole("button", { name: "Remove condition" }));
    await save();
    await waitFor(() => expect(settings().conditions).not.toHaveProperty("expression"));
    expect(sent[1]).toMatchObject({ expression: "" });
  });

  it("may choose alone, and says why a stored one no longer works", async () => {
    store("unred > 0", { message: "unknown name unred", position: 1 });
    await renderApp("/admin/schedule");
    expect(await screen.findByText("At character 1: unknown name unred")).toBeInTheDocument();
    expect(screen.getByText(/no update of what's being read starts/)).toBeInTheDocument();
    for (const name of ["Started", "Not completed", "Also automatic downloads"]) {
      await userEvent.click(screen.getByRole("checkbox", { name }));
    }
    expect(screen.queryByText(/Turn at least one on/)).not.toBeInTheDocument();
    expect(screen.getByText(/Panelarr checks series for which unred > 0 is true/)).toBeInTheDocument();
  });

  it("isn't offered by a server without expressions", async () => {
    let probed = false;
    server.use(
      http.post(mockUrl("/library/matches"), () => {
        probed = true;
        return new HttpResponse(null, { status: 404 });
      }),
    );
    await renderApp("/admin/schedule");
    await screen.findByRole("checkbox", { name: "Started" });
    await waitFor(() => expect(probed).toBe(true));
    await pause(50);
    expect(screen.queryByText(/Advanced/)).not.toBeInTheDocument();
  });
});

describe("a view's definition", () => {
  it("carries its condition, and an empty one says it was removed", () => {
    expect(toDefinition(fromDefinition({ expression: "started" }))).toMatchObject({ expression: "started" });
    expect(toDefinition(fromDefinition({ expression: "" }))).toMatchObject({ expression: "" });
    expect(toDefinition(fromDefinition({}))).not.toHaveProperty("expression");
  });

  it("narrows the library to what matches", () => {
    const entry = (id: string) => ({ work: { id, title: id } }) as components["schemas"]["LibraryEntry"];
    const shown = viewLibrary([entry("a"), entry("b")], fromDefinition({}), 0, new Set(["b"]));
    expect(shown.map((e) => e.work.id)).toEqual(["b"]);
  });
});
