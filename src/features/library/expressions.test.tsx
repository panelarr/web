// SPDX-License-Identifier: GPL-3.0-or-later

import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QUIET_MS } from "@/api/library-refresh";
import type { components } from "@/api/schema.gen";
import { countsText, type UpdateRun } from "@/features/updates/runs";
import { unifiedChapters } from "@/mocks/chapters";
import { db, type MockLibraryView, newId } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { DEFAULT_UPDATE_SETTINGS } from "@/mocks/update-runs";
import { tickMatching } from "@/mocks/works";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { ANSWER_LIMIT, QUIET_LIMIT, TYPING_PAUSE_MS, UPDATE_EXAMPLES } from "./expressions";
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
    // Nothing above the works says it: the count and the filter button do.
    expect(screen.queryByText(STARTED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /condition$/ })).not.toBeInTheDocument();
    const filter = screen.getByRole("button", { name: "Filter, sort and display (1 filters on)" });
    expect(filter).toHaveClass("text-primary");

    const sheet = await openSheet();
    expect(within(sheet).getByText("Advanced: a condition (in use)")).toBeInTheDocument();
    expect(field(sheet)).toHaveValue(STARTED);
    await userEvent.click(within(sheet).getByRole("button", { name: "Remove condition" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(titles()).toHaveLength(3));
    await waitFor(() => expect(definitionOf("Reading")).not.toHaveProperty("expression"), { timeout: 3000 });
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
    // Read once events pause; what is new comes after the cards already there.
    await waitFor(() => expect(titles()).toEqual(["The Lantern Keeper", "Iron Garden"]), { timeout: QUIET_MS + 3000 });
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

  it("says nothing about a failure that the next try puts right", async () => {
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
    let said = false;
    const watch = new MutationObserver(() => {
      said ||= document.body.textContent?.includes("without it") ?? false;
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    await renderApp("/");
    await waitFor(() => expect(titles()).toEqual(["Iron Garden"]));
    watch.disconnect();
    expect(said).toBe(false);
  });

  it("says that nothing matches it, and leads to it", async () => {
    view("Reading", { expression: "unread > 999" });
    await renderApp("/");
    expect(await screen.findByText("Nothing matches this view's condition")).toBeInTheDocument();
    expect(screen.getByText("unread > 999")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show everything" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit condition" }));
    const sheet = await screen.findByRole("dialog");
    expect(field(sheet)).toHaveValue("unread > 999");
    await waitFor(() => expect(within(sheet).getByText("Advanced: a condition (in use)")).toHaveFocus());
  });

  it("names the condition when the view's other filters leave nothing", async () => {
    view("Reading", { expression: STARTED, filters: { unread: "exclude" } });
    await renderApp("/");
    expect(await screen.findByText(/It also has a condition/)).toHaveTextContent(STARTED);
    expect(screen.getByRole("button", { name: "Edit view" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit condition" })).toBeInTheDocument();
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

  it("leaves a condition refused at Save out of the summary, and doesn't name the field", async () => {
    // The count can't be had, so the text is left to the server to refuse.
    server.use(
      http.post(mockUrl("/library/matches"), async ({ request }) => {
        const { expression } = (await request.clone().json()) as { expression: string };
        // The empty one still answers, which is how the app knows there are conditions.
        return expression ? problem(403, "forbidden", "Refused") : undefined;
      }),
    );
    await renderApp("/admin/schedule");
    await userEvent.click(await screen.findByText("Advanced: a condition"));
    await type(await box(), "unred > 0");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "false"));
    await save();
    const alert = (await screen.findByText("Not saved")).closest("[role=alert]") as HTMLElement;
    expect(alert).toHaveTextContent("The condition: unknown name unred");
    expect(alert).not.toHaveTextContent("conditions.expression");
    expect(screen.queryByText(/Of those, only series for which/)).not.toBeInTheDocument();
  });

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

const busy = () =>
  HttpResponse.json(
    { type: "about:blank", title: "Busy", status: 429, code: "busy" },
    { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "3" } },
  );

describe("the update settings' own words", () => {
  const box = () => screen.findByRole("textbox", { name: "Must be true as well" });
  const open = async () => {
    await renderApp("/admin/schedule");
    await userEvent.click(await screen.findByText("Advanced: a condition"));
  };

  it("offers examples that keep what is being read, and says what is left out", async () => {
    await open();
    for (const { label } of UPDATE_EXAMPLES) {
      expect(screen.getByRole("button", { name: new RegExp(`^${label}`) })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: /caught up with/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Their new chapters are found only by the full update\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Update everything" }));
    expect(screen.getByText(/full update is off, so their new chapters won't be found/)).toBeInTheDocument();
    expect(screen.queryByText(/applies to these too/)).not.toBeInTheDocument();
    await type(await box(), "unread > 999");
    expect(await screen.findByText(/No work in your own library matches\./)).toHaveClass("text-warning");
    expect(screen.getByText(/The condition below applies to these too\./)).toBeInTheDocument();
  });

  it("doesn't take its own save for somebody else's change", async () => {
    await renderApp("/admin/schedule");
    await userEvent.click(await screen.findByRole("checkbox", { name: "Also automatic downloads" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Started" }));
    await pause(50);
    expect(screen.queryByText(/changed elsewhere/)).not.toBeInTheDocument();
  });

  it("reads the summary out once a condition is taken, not at each letter or with a mistake", async () => {
    await open();
    const summary = screen.getByText(/Panelarr checks/);
    expect(summary).toHaveAttribute("aria-live", "polite");
    const said = new Set<string>();
    new MutationObserver(() => said.add(summary.textContent ?? "")).observe(summary, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    await type(await box(), "unread < 50");
    expect([...said]).toEqual([]);
    await waitFor(() => expect(summary).toHaveTextContent("unread < 50 is true"));
    expect(said.size).toBe(1);
    await userEvent.type(await box(), " && unred");
    await screen.findByText(/unknown name unred/);
    expect(said.size).toBe(1);
  });
});

describe("a count that can't be had", () => {
  const limit = ANSWER_LIMIT.ms;
  const quiet = QUIET_LIMIT.ms;
  beforeEach(() => {
    QUIET_LIMIT.ms = 50;
  });
  afterEach(() => {
    onlineManager.setOnline(true);
    ANSWER_LIMIT.ms = limit;
    QUIET_LIMIT.ms = quiet;
  });

  async function switchToReading() {
    view("All");
    view("Reading", { expression: STARTED });
    await renderApp("/");
    await waitFor(() => expect(titles()).toHaveLength(3));
  }
  const choose = async () => {
    await userEvent.click(within(screen.getByRole("heading", { level: 1 })).getByRole("button", { name: "All" }));
    await userEvent.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: /^Reading/ }));
  };
  const showsTheRest = async (why: RegExp) => {
    expect(await screen.findByText(why)).toHaveTextContent("Showing the view without it for now");
    expect(screen.getByText(/^This view's condition:/)).toHaveTextContent(STARTED);
    expect(screen.queryByText(/^Only works for which/)).not.toBeInTheDocument();
    expect(titles()).toHaveLength(3);
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  };

  it("shows the library offline, and applies the condition once back", async () => {
    await switchToReading();
    await act(async () => onlineManager.setOnline(false));
    await choose();
    await showsTheRest(/Check your connection/);
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(titles()).toEqual(["The Lantern Keeper"]));
  });

  it("shows the library while the server is busy, with a way to try at once", async () => {
    let asked = 0;
    server.use(
      http.post(mockUrl("/library/matches"), () => {
        asked++;
        return busy();
      }),
    );
    await switchToReading();
    await choose();
    await showsTheRest(/Busy/);
    const before = asked;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(asked).toBeGreaterThan(before));
  });

  it("stops waiting for an answer that doesn't come", async () => {
    ANSWER_LIMIT.ms = 200;
    server.use(http.post(mockUrl("/library/matches"), () => delay("infinite")));
    await switchToReading();
    await choose();
    await showsTheRest(/Check your connection/);
  });

  /** From now on the server answers only when told to. */
  function holdAnswers() {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    server.use(
      http.post(mockUrl("/library/matches"), async () => {
        asked++;
        await released;
        return HttpResponse.json({ work_ids: [workId("The Lantern Keeper")] });
      }),
    );
    return { release: () => release(), asked: () => asked };
  }
  const staysThroughTheAnswer = async (notice: RegExp, held: ReturnType<typeof holdAnswers>) => {
    await waitFor(() => expect(held.asked()).toBe(1));
    await pause(50);
    expect(screen.getByText(notice)).toHaveTextContent("without it");
    expect(titles()).toHaveLength(3);
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    held.release();
    await waitFor(() => expect(titles()).toEqual(["The Lantern Keeper"]));
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  };

  it("keeps the works and the notice while it asks again once back online", async () => {
    await switchToReading();
    await act(async () => onlineManager.setOnline(false));
    await choose();
    await showsTheRest(/Check your connection/);
    const held = holdAnswers();
    // Said already: being online again is no reason to fall quiet.
    QUIET_LIMIT.ms = 60_000;
    await act(async () => onlineManager.setOnline(true));
    await staysThroughTheAnswer(/Check your connection/, held);
  });

  it("keeps the works, the notice and the button after Try again", async () => {
    server.use(http.post(mockUrl("/library/matches"), busy));
    await switchToReading();
    await choose();
    await showsTheRest(/Busy/);
    const held = holdAnswers();
    const again = screen.getByRole("button", { name: "Try again" });
    await userEvent.click(again);
    await waitFor(() => expect(held.asked()).toBe(1));
    expect(again).toBeInTheDocument();
    expect(again).toHaveFocus();
    await staysThroughTheAnswer(/Busy/, held);
  });

  it("keeps the works and the notice when a failed condition is asked again after reading", async () => {
    server.use(
      http.post(mockUrl("/library/matches"), () =>
        HttpResponse.json(
          { type: "about:blank", title: "Refused", status: 403, code: "forbidden" },
          { status: 403, headers: { "Content-Type": "application/problem+json" } },
        ),
      ),
    );
    await switchToReading();
    await choose();
    expect(await screen.findByText(/Refused/)).toHaveTextContent("Showing the view without it for now");
    const held = holdAnswers();
    const chapter = read("Iron Garden");
    emit("progress.synced", { work_id: workId("Iron Garden"), chapter_id: chapter.id, page: 0, completed: true });
    await staysThroughTheAnswer(/Refused/, held);
  });

  const again = async () => userEvent.click(screen.getByRole("button", { name: "Try again" }));
  const afterReading = async () => {
    const chapter = read("Iron Garden");
    emit("progress.synced", { work_id: workId("Iron Garden"), chapter_id: chapter.id, page: 0, completed: true });
  };
  it.each([
    [500, "Try again", again],
    [500, "a reading event", afterReading],
    [429, "Try again", again],
    [429, "a reading event", afterReading],
  ])("keeps the works and the notice after a final %i when asked again by %s", async (status, _, ask) => {
    let asked = 0;
    let wait = "0";
    server.use(
      http.post(mockUrl("/library/matches"), () => {
        asked++;
        return HttpResponse.json(
          { type: "about:blank", title: "Failing", status, code: status === 429 ? "busy" : "internal" },
          { status, headers: { "Content-Type": "application/problem+json", "Retry-After": wait } },
        );
      }),
    );
    // Long enough that falling quiet again would show.
    QUIET_LIMIT.ms = 60_000;
    await switchToReading();
    await choose();
    // A failure said as an alert is the final one.
    const notice = () => screen.getByText(/Showing the view without it for now/);
    await waitFor(() => expect(notice()).toHaveAttribute("role", "alert"), { timeout: 8000 });
    wait = "1";
    const before = asked;
    await ask();
    // The second request of the round: the first one's failure is in.
    await waitFor(() => expect(asked).toBeGreaterThan(before + 1), { timeout: QUIET_MS + 4000 });
    expect(notice()).toBeInTheDocument();
    expect(titles()).toHaveLength(3);
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("keeps saying in the settings that it couldn't be checked while it tries again", async () => {
    server.use(http.post(mockUrl("/library/matches"), busy));
    await renderApp("/admin/schedule");
    // The field is only there on a server that has expressions: a busy one has.
    await userEvent.click(await screen.findByText("Advanced: a condition"));
    await type(await screen.findByRole("textbox", { name: "Must be true as well" }), "unread < 50");
    expect(await screen.findByText(/It couldn't be checked/)).toBeInTheDocument();
    const held = holdAnswers();
    const again = screen.getByRole("button", { name: "Try again" });
    await userEvent.click(again);
    await waitFor(() => expect(held.asked()).toBe(1));
    await pause(50);
    expect(screen.getByText(/It couldn't be checked/)).toBeInTheDocument();
    expect(again).toHaveFocus();
    held.release();
    expect(await screen.findByText(/in your own library match/)).toBeInTheDocument();
  });

  it.each([
    ["offline", () => act(async () => onlineManager.setOnline(false))],
    ["with a busy server", async () => void server.use(http.post(mockUrl("/library/matches"), busy))],
  ])("leaves Save in the settings open %s", async (_, cutOff) => {
    await renderApp("/admin/schedule");
    await userEvent.click(await screen.findByText("Advanced: a condition"));
    await cutOff();
    await type(await screen.findByRole("textbox", { name: "Must be true as well" }), "unread < 50");
    expect(await screen.findByText(/It couldn't be checked/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "false");
  });
});

describe("a skipped update", () => {
  it("blames the condition when that was why", () => {
    const run = { state: "skipped", counts: {}, expression_error: { message: "unknown name unred" } };
    expect(countsText(run as unknown as UpdateRun)).toMatch(/condition .* can't be used/);
  });
});
