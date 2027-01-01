// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiBaseUrl } from "@/api/client";
import { formatClock } from "@/lib/format";
import { db, resetDb } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { type QueueRest, restText } from "./resting";

const next = new Date(Date.now() + 20 * 60_000).toISOString();
const rest: QueueRest = {
  kind: "update.series",
  limit_key: "source:example:1002",
  source_id: "example:1002",
  since: new Date(Date.now() - 3_600_000).toISOString(),
  reason: "The site's answer couldn't be read.",
  next_try_at: next,
  waiting: 312,
};

/** The paths the app asked the server for, from now on. */
const asked: string[] = [];
function record({ request }: { request: Request }) {
  asked.push(new URL(request.url).pathname.replace(new URL(apiBaseUrl()).pathname, ""));
}
function watchRequests() {
  asked.length = 0;
  server.events.on("request:start", record);
}
const times = (path: string) => asked.filter((p) => p === path).length;

afterEach(() => {
  server.events.removeListener("request:start", record);
  vi.useRealTimers();
});

describe("a resting source in words", () => {
  it("says when it is tried again and how much waits", () => {
    expect(restText(rest)).toBe(
      `This source keeps failing. Panelarr tries again at ${formatClock(next)}; 312 checks wait for it.`,
    );
    expect(restText({ ...rest, kind: "match.source", waiting: 1 })).toContain("1 search waits for it.");
    expect(restText({ ...rest, kind: "other", waiting: 0 })).toContain("no tasks wait for it.");
    const { next_try_at: _, ...trying } = rest;
    expect(restText(trying)).toContain("Panelarr is trying it again now;");
  });

  it("doesn't give a next try that has passed as a time to come", () => {
    const at = new Date(next);
    for (const now of [at, new Date(at.getTime() + 1), new Date(at.getTime() + 3 * 86_400_000)]) {
      expect(restText(rest, now)).toContain("Panelarr tries again as soon as it can;");
    }
    expect(restText(rest, new Date(at.getTime() - 1))).toContain("tries again at ");
  });

  it("gives the time of day, with the date only from a day away", () => {
    const now = new Date("2030-03-10T23:50:00");
    expect(formatClock("2030-03-11T00:05:00", now)).not.toContain("2030");
    expect(formatClock("2030-03-12T00:05:00", now)).toContain("2030");
  });
});

describe("the queue page", () => {
  it("lists what rests, with the source, since when and why", async () => {
    resetDb("resting-source");
    await renderApp("/admin/queue");
    const section = await screen.findByRole("region", { name: "Sources that keep failing" });
    expect(await within(section).findByText("Sample Scans · Chapter checks")).toBeInTheDocument();
    expect(within(section).getByText("Sample Scans · Searches")).toBeInTheDocument();
    expect(within(section).getByText(/312 checks wait for it\./)).toBeInTheDocument();
    expect(within(section).getAllByText(/^Since .*Last error: The site's answer/)).toHaveLength(2);
  });

  it("says nothing when no source rests", async () => {
    await renderApp("/admin/queue");
    await screen.findByText("download.chapter", { selector: "p" });
    expect(screen.queryByRole("region", { name: "Sources that keep failing" })).not.toBeInTheDocument();
  });
});

describe("the updates page", () => {
  it("says that checks wait, and links an admin to the reason", async () => {
    resetDb("resting-source");
    await renderApp("/updates");
    expect(await screen.findByText(/312 checks wait for a source that keeps failing/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See which source and why" })).toHaveAttribute("href", "/admin/queue");
    expect(screen.getByRole("button", { name: "Update everything" })).toHaveAttribute("aria-disabled", "false");
  });

  it("asks every 30 s while checks wait, and fetches the feed again once fewer do", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetDb("resting-source");
    watchRequests();
    await renderApp("/updates");
    await screen.findByText(/312 checks wait/);
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await pass(20_000);
    expect(times("/me/updates/status")).toBe(1);
    await pass(15_000);
    expect(times("/me/updates/status")).toBe(2);
    expect(times("/me/updates")).toBe(1);
    db().updates.waiting = 100;
    await pass(30_000);
    await screen.findByText(/100 checks wait/);
    expect(times("/me/updates")).toBe(2);
  });

  it("gives others no link", async () => {
    resetDb("user");
    db().updates.waiting = 1;
    await renderApp("/updates");
    expect(await screen.findByText(/1 check waits for a source/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "See which source and why" })).not.toBeInTheDocument();
  });
});

describe("a work's sources", () => {
  function pendingWork(userId?: string) {
    for (const source of db().sources) source.health = { status: "ok" };
    const user = db().users.find((u) => u.id === (userId ?? db().currentUserId));
    if (!user) throw new Error("no user");
    Object.assign(user.grants, { all_sources: true });
    addToLibrary(user, "ent_1002");
    const work = db().works[0];
    if (!work) throw new Error("no work");
    return work;
  }
  const row = (name: string) => screen.getByText(name, { selector: "span" }).closest("li") as HTMLElement;

  it("shows an admin why a search waits, without a spinner", async () => {
    db().resting = [{ ...rest, kind: "match.source", waiting: 3 }];
    const work = pendingWork();
    watchRequests();
    await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findByText("Waiting for the source")).toBeInTheDocument();
    expect(times("/queue")).toBe(1);
    const resting = row("Sample Scans");
    expect(within(resting).getByText(/3 searches wait for it\. “Search again” asks right away\./)).toBeInTheDocument();
    expect(resting.querySelector(".animate-spin")).toBeNull();
    // The other source is searched as usual.
    expect(row("Example Source").querySelector(".animate-spin")).not.toBeNull();
  });

  it("shows the work to an admin of an older server, which doesn't say what rests", async () => {
    const work = pendingWork();
    let answered = false;
    server.use(
      http.get(`${apiBaseUrl()}/queue`, () => {
        answered = true;
        // Not declared as JSON, so the check against today's spec leaves this old answer alone.
        return new HttpResponse(JSON.stringify({ kinds: [] }), { headers: { "Content-Type": "text/plain" } });
      }),
    );
    const { queryClient } = await renderApp(`/works/${work.id}?tab=sources`);
    await vi.waitFor(() => {
      expect(answered).toBe(true);
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.getAllByText("Searching…")).toHaveLength(2);
  });

  it("tells a rest only on a pending search, and only of searches", async () => {
    const work = pendingWork();
    const other = db().sources.find((s) => s.name === "Example Source");
    const done = db().matching[work.id]?.find((r) => r.source.name === "Sample Scans");
    if (!other || !done) throw new Error("no source");
    done.status = "no_match";
    db().resting = [
      { ...rest, kind: "match.source" },
      { ...rest, kind: "match.source", source_id: other.id, limit_key: `source:${other.id}` },
    ];
    const { queryClient } = await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findByText("Waiting for the source")).toBeInTheDocument();
    expect(within(row("Sample Scans")).getByText("Not found")).toBeInTheDocument();
    expect(within(row("Sample Scans")).queryByText(/keeps failing/)).not.toBeInTheDocument();

    // Chapter checks that rest say nothing about a search.
    done.status = "pending";
    db().resting = [
      { ...rest, kind: "update.series" },
      { ...rest, kind: "match.source", source_id: other.id, limit_key: `source:${other.id}` },
    ];
    await act(() => queryClient.invalidateQueries());
    expect(await within(row("Sample Scans")).findByText("Searching…")).toBeInTheDocument();
    expect(within(row("Example Source")).getByText("Waiting for the source")).toBeInTheDocument();
  });

  it("stops spinning after a minute for someone who isn't told about rests", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetDb("user");
    const work = pendingWork();
    watchRequests();
    await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findAllByText("Searching…")).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(50_000));
    expect(screen.queryByText("Still waiting")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getAllByText("Still waiting")).toHaveLength(2);
    expect(row("Sample Scans").querySelector(".animate-spin")).toBeNull();
    expect(within(row("Sample Scans")).queryByText(/Search again/)).not.toBeInTheDocument();
    expect(within(row("Sample Scans")).getByText(/The search hasn't finished yet\./)).toBeInTheDocument();
    expect(times("/queue")).toBe(0);
  });

  it("starts the minute again on “Search again”, and once a search has ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const work = pendingWork();
    const { queryClient } = await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findAllByText("Searching…")).toHaveLength(2);
    const minute = () => act(() => vi.advanceTimersByTimeAsync(60_000));
    await minute();
    expect(screen.getAllByText("Still waiting")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Search again" }));
    expect(await screen.findAllByText("Searching…")).toHaveLength(2);
    expect(row("Sample Scans").querySelector(".animate-spin")).not.toBeNull();
    await minute();
    expect(screen.getAllByText("Still waiting")).toHaveLength(2);

    const rows = db().matching[work.id] ?? [];
    for (const r of rows) r.status = "no_match";
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findAllByText("Not found")).toHaveLength(2);
    for (const r of rows) r.status = "pending";
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findAllByText("Searching…")).toHaveLength(2);
    expect(screen.queryByText("Still waiting")).not.toBeInTheDocument();
  });
});
