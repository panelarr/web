// SPDX-License-Identifier: GPL-3.0-or-later

import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";
import { db, resetDb } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { runCounts } from "@/mocks/update-runs";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { applyRunEvent, keepEnd } from "./run-events";
import { itemNote } from "./run-items";
import { conditionsText, countsText, percent, type UpdateRun } from "./runs";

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

  it("puts conditions into words", () => {
    expect(conditionsText({ ...base, match: "any" }, "you")).toBe(
      "Series that you have started, series whose publication isn't completed or cancelled.",
    );
    expect(conditionsText({ ...base, started: false, not_completed: false, auto_download: true }, "anyone")).toBe(
      "Series whose new chapters are downloaded automatically.",
    );
  });

  it("explains a line", () => {
    expect(itemNote({ state: "waiting" })).toMatch(/nothing you need to do/);
    expect(itemNote({ state: "skipped", error: "source unavailable" })).toMatch(/turned off/);
    expect(itemNote({ state: "queued" })).toBeUndefined();
  });

  it("keeps a run's end", () => {
    expect(keepEnd({ state: "cancelled" }, { state: "finished" })).toEqual({ state: "cancelled" });
    expect(keepEnd({ state: "running" }, { state: "finished" })).toEqual({ state: "finished" });
  });

  it("reads status and lists again for a run it doesn't know", () => {
    const client = new QueryClient();
    client.setQueryData(["update-runs"], {});
    applyRunEvent(client, { run_id: "x", kind: "full", everyone: false, state: "running", counts });
    expect(client.getQueryState(["update-runs"])?.isInvalidated).toBe(true);
  });
});
