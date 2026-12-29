// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatClock } from "@/lib/format";
import { db, resetDb } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { renderApp } from "@/test/render";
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

afterEach(() => {
  vi.useRealTimers();
});

describe("a resting source in words", () => {
  it("says when it is tried again and how much waits", () => {
    expect(restText(rest)).toBe(
      `This source isn't answering. Panelarr tries again at ${formatClock(next)}; 312 checks wait for it.`,
    );
    expect(restText({ ...rest, kind: "match.source", waiting: 1 })).toContain("1 search waits for it.");
    expect(restText({ ...rest, kind: "other", waiting: 0 })).toContain("no tasks wait for it.");
    const { next_try_at: _, ...trying } = rest;
    expect(restText(trying)).toContain("Panelarr is trying it again now;");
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
    const section = await screen.findByRole("region", { name: "Sources that aren't answering" });
    expect(await within(section).findByText("Sample Scans · Chapter checks")).toBeInTheDocument();
    expect(within(section).getByText("Sample Scans · Searches")).toBeInTheDocument();
    expect(within(section).getByText(/312 checks wait for it\./)).toBeInTheDocument();
    expect(within(section).getAllByText(/^Since .*Last error: The site's answer/)).toHaveLength(2);
  });

  it("says nothing when no source rests", async () => {
    await renderApp("/admin/queue");
    await screen.findByText("download.chapter", { selector: "p" });
    expect(screen.queryByRole("region", { name: "Sources that aren't answering" })).not.toBeInTheDocument();
  });
});

describe("the updates page", () => {
  it("says that checks wait, and links an admin to the reason", async () => {
    resetDb("resting-source");
    await renderApp("/updates");
    expect(await screen.findByText(/312 checks wait for a source that isn't answering/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See which source and why" })).toHaveAttribute("href", "/admin/queue");
    expect(screen.getByRole("button", { name: "Check for new chapters" })).toBeEnabled();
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
    await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findByText("Waiting for the source")).toBeInTheDocument();
    const resting = row("Sample Scans");
    expect(within(resting).getByText(/3 searches wait for it\. “Search again” asks right away\./)).toBeInTheDocument();
    expect(resting.querySelector(".animate-spin")).toBeNull();
    // The other source is searched as usual.
    expect(row("Example Source").querySelector(".animate-spin")).not.toBeNull();
  });

  it("stops spinning after a while for someone who isn't told about rests", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetDb("user");
    const work = pendingWork();
    await renderApp(`/works/${work.id}?tab=sources`);
    expect(await screen.findAllByText("Searching…")).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getAllByText("Still waiting")).toHaveLength(2);
    expect(row("Sample Scans").querySelector(".animate-spin")).toBeNull();
    expect(within(row("Sample Scans")).queryByText(/Search again/)).not.toBeInTheDocument();
  });
});
