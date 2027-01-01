// SPDX-License-Identifier: GPL-3.0-or-later

import { focusManager, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import { db, resetDb } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { DEFAULT_UPDATE_SETTINGS, runCounts } from "@/mocks/update-runs";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { itemNote, type Reader } from "./reasons";
import { applyRunEvent, keepEnd } from "./run-events";
import { LIST_REFRESH } from "./run-items";
import { conditionsText, countsText, percent, type UpdateRun } from "./runs";
import { ANSWER_LIMIT } from "./use-run";

const runs = () => db().updates.runs ?? [];
const run = (n: number) => {
  const found = runs()[n];
  if (!found) throw new Error("no run");
  return found;
};

function library() {
  const user = db().users[0];
  if (!user) throw new Error("no user");
  addToLibrary(user, "ent_1001");
}

describe("the two buttons", () => {
  it("say what each updates and when it is scheduled, and start the caller's own", async () => {
    library();
    await renderApp("/updates");
    const reading = await screen.findByRole("button", { name: "Update what I'm reading" });
    await waitFor(() =>
      expect(reading).toHaveAccessibleDescription(
        /you have started and whose publication isn't completed or cancelled, and series whose new chapters are downloaded automatically\. Scheduled for everyone: in/,
      ),
    );
    expect(screen.getByRole("button", { name: "Update everything" })).toHaveAccessibleDescription(
      /Every series in your library/,
    );
    await userEvent.click(reading);
    const card = await screen.findByRole("region", { name: "Your reading update" });
    expect(within(card).getByRole("link", { name: /See every series/ })).toHaveAttribute(
      "href",
      `/updates/runs/${run(0).id}`,
    );
    expect(run(0).user_id).toBe(db().users[0]?.id);
  });

  it("show the running update, and cancel it", async () => {
    resetDb("updating");
    await renderApp("/updates");
    const card = await screen.findByRole("region", { name: "Your reading update" });
    expect(within(card).getByRole("progressbar")).toHaveAttribute("aria-valuetext", expect.stringMatching(/of 12/));
    expect(screen.getByRole("button", { name: "Update everything" })).toHaveAttribute("aria-disabled", "true");
    const cancel = within(card).getByRole("button", { name: "Cancel update" });
    expect(cancel).toHaveAccessibleDescription("Checks already running will finish.");
    await userEvent.click(cancel);
    await waitFor(() => expect(within(card).getByText("Cancelled")).toBeInTheDocument());
    expect(run(0).state).toBe("cancelled");
  });

  it("lead to the update already going on, without an error", async () => {
    resetDb("updating");
    const id = run(0).id;
    // Started elsewhere after this page read the status.
    server.use(
      http.get(mockUrl("/me/updates/status"), () => Response.json({ checking: 0, waiting: 0, failing: 0 }), {
        once: true,
      }),
    );
    const { router } = await renderApp("/updates");
    await userEvent.click(await screen.findByRole("button", { name: "Update everything" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/updates/runs/${id}`));
    expect(screen.queryByText(/an update is running/)).not.toBeInTheDocument();
  });

  it("tell others only that an update for everyone goes on", async () => {
    resetDb("updating");
    db().currentUserId = db().users[1]?.id;
    await renderApp("/updates");
    expect(await screen.findByText("An update for everyone is going on.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel update" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /See every series/ })).not.toBeInTheDocument();
  });
});

describe("a run's page", () => {
  it("lists the series, failures first to find, with what to do and the technical text on demand", async () => {
    resetDb("updating");
    const { router } = await renderApp(`/updates/runs/${run(0).id}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Your reading update" })).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Series in this update" });
    expect(within(list).getByText("Sample Work 00001")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show failures" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ state: "failed" }));
    await waitFor(() => expect(screen.queryByText("Sample Work 00001")).not.toBeInTheDocument());
    const failed = await screen.findByRole("list", { name: "Series in this update" });
    expect(within(failed).getAllByText(/Its chapters couldn't be fetched/).length).toBeGreaterThan(0);
    expect(within(failed).getAllByText(/^source_failed:/)[0]).not.toBeVisible();
    await userEvent.click(within(failed).getAllByText("Details")[0] as HTMLElement);
    expect(within(failed).getAllByText(/^source_failed:/)[0]).toBeVisible();
    expect(screen.getByRole("button", { name: /^Failed/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("reads a long list a page at a time", async () => {
    resetDb("big-update");
    const asked: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (request.url.includes("/items")) asked.push(new URL(request.url).search);
    });
    await renderApp(`/updates/runs/${run(0).id}`);
    await screen.findByRole("list", { name: "Series in this update" });
    expect(screen.getByRole("button", { name: /^All/ })).toHaveTextContent("10,000");
    await userEvent.click(screen.getByRole("button", { name: "Show more series" }));
    await waitFor(() => expect(asked).toEqual(["?page_size=200", "?page_size=200&page_token=200"]));
    server.events.removeAllListeners("request:start");
  });

  it("follows the run by its events and never goes back from how it ended", async () => {
    resetDb("updating");
    const own = run(0);
    const { queryClient } = await renderApp(`/updates/runs/${own.id}`);
    await screen.findByText(/6 of 12 series checked|of 12 series checked/);
    own.hold = false;
    const event = (state: UpdateRun["state"]) =>
      act(() =>
        applyRunEvent(queryClient, {
          run_id: own.id,
          kind: "reading",
          everyone: false,
          state,
          counts: { ...runCounts(own), done: 12, queued: 0, checking: 0, waiting: 0, failed: 0, skipped: 0 },
        }),
      );
    own.processed = own.total;
    own.state = "finished";
    await event("finished");
    expect(await screen.findByText("Finished")).toBeInTheDocument();
    await event("running");
    expect(screen.getByText("Finished")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel update" })).not.toBeInTheDocument();
  });

  it("says when an update isn't there", async () => {
    server.use(http.get(mockUrl("/updates/runs/:id"), () => problem(404, "not_found", "Not found")));
    await renderApp("/updates/runs/0c9e1b52-7a41-4d0e-9f6a-000000000099");
    expect(await screen.findByText("This update isn't here")).toBeInTheDocument();
  });

  it("warns when the server stops answering while the update runs", async () => {
    resetDb("updating");
    const id = run(0).id;
    const { queryClient } = await renderApp(`/updates/runs/${id}`);
    await screen.findByRole("button", { name: "Cancel update" });
    server.use(http.get(mockUrl("/updates/runs/:id"), () => Response.error()));
    await act(() => queryClient.refetchQueries({ predicate: (q) => q.queryKey[1] === "/updates/runs/{run_id}" }));
    expect(await screen.findByText("Can't reach the server, so this may be out of date.")).toBeInTheDocument();
  });
});

describe("running and past updates", () => {
  it("lists them, and lets an admin start one for everyone", async () => {
    resetDb("updating");
    const { router } = await renderApp("/updates/runs");
    expect(await screen.findByText(/another update for everyone was going on/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Your reading update/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Update everything for everyone" }));
    // One is running: it is shown.
    await waitFor(() => expect(router.state.location.pathname).toBe(`/updates/runs/${run(1).id}`));
  });

  it("gives others no control over updates for everyone", async () => {
    resetDb("updating");
    db().currentUserId = db().users[1]?.id;
    await renderApp("/updates/runs");
    expect(await screen.findByText("No updates yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /for everyone/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Schedule and conditions" })).not.toBeInTheDocument();
  });
});

describe("the schedule", () => {
  it("says what the choice means, refuses what can't work, and saves", async () => {
    await renderApp("/admin/schedule");
    expect(
      await screen.findByText(/^Every 6 hours, Panelarr checks series that someone has started/),
    ).toBeInTheDocument();
    const hours = screen.getByRole("spinbutton", { name: "Hours between updates of what's being read" });
    await userEvent.clear(hours);
    await userEvent.type(hours, "0");
    expect(hours).toHaveAccessibleDescription(/from 1 to 168/);
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.clear(hours);
    await userEvent.type(hours, "1");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "When both are on" }), "any");
    await userEvent.click(screen.getByRole("checkbox", { name: "Update everything" }));
    expect(
      screen.getByText(/^Every hour, Panelarr checks series that someone has started, series whose publication/),
    ).toHaveTextContent("The update of everything doesn't run by itself.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(db().updates.settings).toMatchObject({
        reading: { enabled: true, interval_hours: 1 },
        full: { enabled: false, interval_hours: 24 },
        conditions: { match: "any" },
      }),
    );
  });

  it("needs a condition", async () => {
    await renderApp("/admin/schedule");
    for (const name of ["Started", "Not completed", "Also automatic downloads"]) {
      await userEvent.click(await screen.findByRole("checkbox", { name }));
    }
    expect(screen.getByRole("alert")).toHaveTextContent("Turn at least one on");
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
  });

  it("is for admins", async () => {
    resetDb("user");
    const { router } = await renderApp("/admin/schedule");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });
});

describe("out of reach", () => {
  afterEach(() => onlineManager.setOnline(true));

  const refetch = (queryClient: QueryClient, path: string) =>
    // Not awaited: offline, the request is held back and never answers.
    act(() => void queryClient.refetchQueries({ predicate: (q) => q.queryKey[1] === path }));

  it("says so instead of spinning on when offline, and that a cancel is held back", async () => {
    resetDb("updating");
    const { queryClient } = await renderApp("/updates");
    const card = await screen.findByRole("region", { name: "Your reading update" });
    await act(async () => onlineManager.setOnline(false));
    await refetch(queryClient, "/updates/runs/{run_id}");
    await refetch(queryClient, "/me/updates/status");
    expect(await within(card).findByText("Can't reach the server, so this may be out of date.")).toBeInTheDocument();
    expect(card.querySelector(".animate-spin")).toBeNull();
    expect(
      screen.getByText("Can't reach the server, so what is shown about updates may be out of date."),
    ).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: "Cancel update" }));
    expect(await within(card).findByText(/Cancel hasn't been sent: you're offline/)).toBeInTheDocument();
    expect(run(0).state).toBe("running");
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(run(0).state).toBe("cancelled"));
  });

  it("says so when a read gets no answer at all", async () => {
    resetDb("updating");
    const { queryClient } = await renderApp(`/updates/runs/${run(0).id}`);
    await screen.findByRole("button", { name: "Cancel update" });
    server.use(http.get(mockUrl("/updates/runs/:id"), () => new Promise<never>(() => {})));
    const limit = ANSWER_LIMIT.ms;
    ANSWER_LIMIT.ms = 50;
    try {
      await refetch(queryClient, "/updates/runs/{run_id}");
      expect(await screen.findByText("Can't reach the server, so this may be out of date.")).toBeInTheDocument();
    } finally {
      ANSWER_LIMIT.ms = limit;
    }
  });

  it("doesn't blame the connection for an error the server answered with", async () => {
    resetDb("updating");
    const { queryClient } = await renderApp("/updates");
    const card = await screen.findByRole("region", { name: "Your reading update" });
    server.use(http.get(mockUrl("/updates/runs/:id"), () => problem(500, "internal", "Failed")));
    await refetch(queryClient, "/updates/runs/{run_id}");
    expect(
      await within(card).findByText("The server didn't say how it is going, so this may be out of date.", undefined, {
        timeout: 10_000,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Can't reach the server/)).not.toBeInTheDocument();
  });

  it("drops the card of an update that isn't there any more", async () => {
    resetDb("updating");
    const { queryClient } = await renderApp("/updates");
    await screen.findByRole("region", { name: "Your reading update" });
    server.use(http.get(mockUrl("/updates/runs/:id"), () => problem(404, "not_found", "Not found")));
    await refetch(queryClient, "/updates/runs/{run_id}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Your reading update" })).not.toBeInTheDocument());
  });
});

describe("the Updates page while your update runs", () => {
  it("shows a short card and leaves the count of all checks out", async () => {
    resetDb("updating");
    await renderApp("/updates");
    const card = await screen.findByRole("region", { name: "Your reading update" });
    expect(within(card).getByText(/^\d+ of 12 checked · \d+ new/)).toBeInTheDocument();
    expect(within(card).queryByText(/Waiting series haven't failed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Checking \d+ series/)).not.toBeInTheDocument();
  });
});

describe("following a run by its events", () => {
  const event = (id: string, done: number) => ({
    run_id: id,
    kind: "full" as const,
    everyone: true,
    state: "running" as const,
    counts: { ...runCounts(run(0)), done },
  });

  it("moves it in the loaded list without reading the list again", () => {
    resetDb("updating");
    const client = new QueryClient();
    const listed = { id: "x", state: "running", counts: runCounts(run(0)) };
    client.setQueryData(["update-runs"], { pages: [{ runs: [] }, { runs: [listed] }], pageParams: ["", "30"] });
    applyRunEvent(client, event("x", 7));
    expect(client.getQueryData(["update-runs"])).toMatchObject({ pages: [{}, { runs: [{ counts: { done: 7 } }] }] });
    expect(client.getQueryState(["update-runs"])?.isInvalidated).toBe(false);
  });

  it("lets a slow reading of the list finish, however many events come", async () => {
    resetDb("updating");
    const client = new QueryClient();
    let reads = 0;
    let answer = (_: unknown) => {};
    const observer = new QueryObserver(client, {
      queryKey: ["update-runs"],
      queryFn: () => {
        reads += 1;
        return reads === 1 ? { pages: [] } : new Promise((resolve) => (answer = resolve));
      },
    });
    const stop = observer.subscribe(() => {});
    await waitFor(() => expect(observer.getCurrentResult().data).toBeDefined());
    applyRunEvent(client, event("new", 1));
    applyRunEvent(client, event("new", 2));
    applyRunEvent(client, event("new", 3));
    expect(reads).toBe(2);
    answer({ pages: [], read: true });
    await waitFor(() => expect(observer.getCurrentResult().data).toMatchObject({ read: true }));
    stop();
  });

  it("keeps the next page asked for while the run moves on", async () => {
    resetDb("big-update");
    const big = run(0);
    Object.assign(big, { state: "running", processed: 100, hold: true, finished_at: undefined });
    const asked: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.get(mockUrl("/updates/runs/:id/items"), async ({ request }) => {
        const search = new URL(request.url).search;
        asked.push(search);
        if (search.includes("page_token")) await held;
      }),
    );
    const every = LIST_REFRESH.ms;
    LIST_REFRESH.ms = 0;
    try {
      const { queryClient } = await renderApp(`/updates/runs/${big.id}`);
      await userEvent.click(await screen.findByRole("button", { name: "Show more series" }));
      big.processed = 150;
      await act(() => applyRunEvent(queryClient, { ...event(big.id, 150), kind: big.kind }));
      // The page shows the new counts, and has had time to read again.
      await screen.findByText(/^158 of 10,000 series checked/);
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
      release();
      const pages = () => queryClient.getQueryData<{ pages: unknown[] }>(["update-items", big.id, "all"])?.pages.length;
      await waitFor(() => expect(pages()).toBe(2));
      // And what was loaded is read again afterwards.
      await waitFor(() => expect(asked.length).toBeGreaterThan(2));
      expect(pages()).toBe(2);
    } finally {
      LIST_REFRESH.ms = every;
    }
  });
});

describe("the schedule, changed by another admin", () => {
  const theirs = () => {
    const settings = db().updates.settings ?? DEFAULT_UPDATE_SETTINGS;
    db().updates.settings = {
      ...settings,
      full: { ...settings.full, enabled: false },
      conditions: { ...settings.conditions, match: "any" },
    };
  };

  it("shows the change when opened again", async () => {
    const { router } = await renderApp("/admin/schedule");
    expect(await screen.findByRole("checkbox", { name: "Update everything" })).toBeChecked();
    await act(() => router.navigate({ to: "/admin/users" }));
    theirs();
    await act(() => router.navigate({ to: "/admin/schedule" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Update everything" })).not.toBeChecked());
    expect(screen.getByRole("combobox", { name: "When both are on" })).toHaveValue("any");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps your edits, says so, and doesn't save over the change", async () => {
    await renderApp("/admin/schedule");
    const hours = await screen.findByRole("spinbutton", { name: "Hours between updates of what's being read" });
    await userEvent.clear(hours);
    await userEvent.type(hours, "3");
    theirs();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("changed elsewhere");
    expect(hours).toHaveValue(3);
    expect(screen.getByRole("checkbox", { name: "Update everything" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(db().updates.settings).toMatchObject({
        reading: { interval_hours: 3 },
        full: { enabled: false },
        conditions: { match: "any" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    focusManager.setFocused(undefined);
  });
});

describe("why series couldn't be checked", () => {
  /** The user's own run, every other line failed: each code in turn. */
  function failures() {
    resetDb("updating");
    const own = run(0);
    Object.assign(own, { total: 20, processed: 20, failEvery: 2, waitEvery: 0, state: "finished" });
    return own.id;
  }

  it("counts the reasons and gives an admin the places to go", async () => {
    await renderApp(`/updates/runs/${failures()}?state=failed`);
    const reasons = await screen.findByRole("list", { name: "Why they failed" });
    // "other" and the code the app doesn't know are the same to a person.
    expect(within(reasons).getByText("Its chapters couldn't be fetched.", { exact: false })).toHaveTextContent(
      "3 series:",
    );
    const list = await screen.findByRole("list", { name: "Series in this update" });
    expect(within(list).getAllByRole("link", { name: /^Solvers/ })[0]).toHaveAttribute(
      "href",
      "/admin/network?tab=solvers",
    );
    expect(within(list).getAllByRole("link", { name: /^Admin → Sources/ }).length).toBeGreaterThan(0);
  });

  it("sends nobody else to an admin's pages", async () => {
    const id = failures();
    const user = db().users[0];
    if (!user) throw new Error("no user");
    user.role = "user";
    user.grants.may_manage_matches = false;
    await renderApp(`/updates/runs/${id}?state=failed`);
    const list = await screen.findByRole("list", { name: "Series in this update" });
    expect(within(list).getByText(/Only an admin can turn it on again/)).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: /^(Admin|Solvers)/ })).not.toBeInTheDocument();
  });

  it("says a condition doesn't work, with the way to the settings for an admin", async () => {
    resetDb("updating");
    const skipped = runs().find((r) => r.expressionError);
    await renderApp(`/updates/runs/${skipped?.id}`);
    expect(await screen.findByText(/This update didn't start/)).toBeInTheDocument();
    expect(screen.getByText(/What is wrong: unread is a number.*at character 1/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Correct it in Admin → Library updates" })).toHaveAttribute(
      "href",
      "/admin/schedule",
    );
  });
});

describe("the words", () => {
  const base = { match: "all", started: true, not_completed: true, auto_download: false } as const;
  const counts = {
    total: 80,
    queued: 60,
    checking: 2,
    waiting: 2,
    done: 14,
    failed: 1,
    skipped: 1,
    cancelled: 0,
    new_chapters: 1,
  };
  const running = { id: "a", kind: "full", everyone: false, trigger: "manual", state: "running" } as const;

  it("counts and measures a run", () => {
    const value: UpdateRun = { ...running, started_at: "2026-12-31T10:00:00Z", counts };
    expect(countsText(value)).toBe("16 of 80 series checked · 1 new chapter · 1 failed · 2 waiting");
    expect(percent(value)).toBe(22);
    expect(countsText({ ...value, state: "skipped" })).toMatch(/Nothing was checked/);
  });

  it("doesn't count cancelled series as checked", () => {
    const value: UpdateRun = {
      ...running,
      state: "cancelled",
      started_at: "2026-12-31T10:00:00Z",
      counts: {
        ...counts,
        total: 12,
        queued: 0,
        checking: 0,
        waiting: 0,
        done: 5,
        failed: 0,
        skipped: 0,
        cancelled: 7,
      },
    };
    expect(percent(value)).toBe(41);
  });

  it("puts conditions into words", () => {
    expect(conditionsText({ ...base, match: "any" }, "you")).toBe(
      "Series that you have started, series whose publication isn't completed or cancelled.",
    );
    expect(conditionsText({ ...base, started: false, not_completed: false, auto_download: true }, "anyone")).toBe(
      "Series whose new chapters are downloaded automatically.",
    );
  });

  const admin: Reader = { admin: true, fixer: true };
  const person: Reader = { admin: false, fixer: false };

  it.each([
    ["rate_limited", /slow down.*later update.*nothing you need to do/, undefined, /slow down.*nothing you need/],
    ["unreachable", /down or didn't answer.*choose another source/, "series", /an admin can add another source/],
    ["challenge", /proof that a person.*tries again by itself.*Network/, "solvers", /by itself.*an admin can set up/],
    ["refused", /asks for a login.*tries again by itself.*Admin → Sources/, "sources", /by itself.*an admin can check/],
    [
      "gone",
      /or the source itself was removed.*choose another/,
      "series",
      /source itself was removed.*an admin can add/,
    ],
    ["unsupported", /set up.*Change its settings/, "sources", /set up.*an admin can add another source/],
    ["source_off", /turned off or no longer installed.*Turn it on/, "sources", /Only an admin can turn it on/],
    ["other", /couldn't be fetched.*later update.*check its sources/, "series", /check its sources/],
    ["added_later", /couldn't be fetched.*later update.*check its sources/, "series", /check its sources/],
  ] as const)("says what to do about a failed line: %s", (code, forAdmin, link, forOthers) => {
    const item = { state: "failed", error: "x", error_code: code } as const;
    expect(itemNote(item, admin)?.text).toMatch(forAdmin);
    expect(itemNote(item, admin)?.link).toBe(link);
    expect(itemNote(item, person)?.text).toMatch(forOthers);
    // Nobody else is sent to an admin's pages.
    expect([undefined, "series"]).toContain(itemNote(item, person)?.link);
  });

  it("lets who may change sources choose another one", () => {
    const item = { state: "failed", error: "x", error_code: "gone" } as const;
    expect(itemNote(item, { admin: false, fixer: true })).toEqual(
      expect.objectContaining({ text: expect.stringMatching(/choose another source/), link: "series" }),
    );
  });

  it("explains a line that hasn't failed", () => {
    const line = (state: "queued" | "waiting" | "skipped", error_code?: string) =>
      itemNote({ state, ...(error_code ? { error: "x", error_code } : {}) }, person)?.text;
    expect(line("waiting")).toMatch(/nothing you need to do/);
    expect(line("waiting", "unreachable")).toMatch(/didn't answer.*checked later by itself/);
    expect(line("queued")).toBeUndefined();
    expect(line("queued", "challenge")).toMatch(/person is visiting\. Panelarr tries again by itself\.$/);
    expect(line("skipped")).toBe("There was nothing to check.");
    expect(line("skipped", "source_off")).toMatch(/turned off.*once the source is back on.*Only an admin/);
    expect(line("skipped", "not_attached")).toMatch(/taken off the series.*nothing you need to do/);
    expect(line("skipped", "not_attached")).not.toMatch(/tries again/);
  });

  it("says why a skipped run checked nothing", () => {
    const value: UpdateRun = {
      ...running,
      state: "skipped",
      started_at: "2026-12-31T10:00:00Z",
      counts,
      expression_error: { message: "no such value" },
    };
    expect(countsText(value)).toMatch(/condition .* can't be used/);
  });

  it("keeps a run's end", () => {
    expect(keepEnd({ state: "cancelled" }, { state: "finished" })).toEqual({ state: "cancelled" });
    expect(keepEnd({ state: "running" }, { state: "finished" })).toEqual({ state: "finished" });
  });

  it("reads status and lists again for a run it doesn't know", () => {
    const client = new QueryClient();
    client.setQueryData(["update-runs"], { pages: [], pageParams: [] });
    applyRunEvent(client, { run_id: "x", kind: "full", everyone: false, state: "running", counts });
    expect(client.getQueryState(["update-runs"])?.isInvalidated).toBe(true);
  });
});
