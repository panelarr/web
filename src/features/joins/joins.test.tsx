// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/mocks/db";
import { askJoins, joinWorkId, seedJoins, tickJoins } from "@/mocks/joins";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const pairs = () => screen.getByRole("list", { name: "Pairs of titles" });
const card = (entry: number) => {
  const join = db().joins[entry];
  if (!join) throw new Error("no pair");
  return screen.findByRole("article", { name: `${join.kept.title} and ${join.joined.title}` });
};
const pair = (entry: number) => {
  const join = db().joins[entry];
  if (!join) throw new Error("no pair");
  return join;
};
/** Runs the joining tasks to their end. */
const work = () =>
  act(async () => {
    for (let i = 0; i < 20 && tickJoins(db()); i++);
  });

/** What the app sent to join. */
function sentJoins() {
  const bodies: unknown[] = [];
  server.events.on("request:start", ({ request }) => {
    if (request.method === "POST" && request.url.includes("/system/joins")) {
      void request
        .clone()
        .json()
        .then((body) => bodies.push(body));
    }
  });
  return bodies;
}

beforeEach(() => {
  server.events.removeAllListeners();
  seedJoins(db());
});

describe("titles that became one", () => {
  it("shows each pair side by side, with why one is left apart", async () => {
    await renderApp("/admin/metadata?tab=joins");
    const held = await card(1);
    const stays = within(held).getByRole("region", { name: "Stays" });
    const goes = within(held).getByRole("region", { name: "Joins it" });
    expect(within(stays).getByRole("link", { name: pair(1).kept.title })).toHaveAttribute(
      "href",
      `/works/${joinWorkId(1, "kept")}`,
    );
    expect(within(goes).getByRole("link", { name: pair(1).joined.title })).toBeInTheDocument();
    expect(await within(goes).findByRole("list", { name: `Sources of ${pair(1).joined.title}` })).toBeInTheDocument();
    for (const fact of ["Followers", "Chapters", "Files", "Sources"]) {
      expect(within(stays).getByText(fact)).toBeInTheDocument();
    }
    expect(within(held).getByText(/A source has a different series on each of the two/)).toBeInTheDocument();
    expect(within(held).getByRole("button", { name: /^Join anyway:/ })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Join safe pairs automatically" })).not.toBeChecked();
  });

  it("warns, joins one pair and shows what was joined", async () => {
    const sent = sentJoins();
    await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(within(await card(0)).getByRole("button", { name: /^Join:/ }));
    const dialog = await screen.findByRole("dialog", { name: "Join these two titles?" });
    expect(within(dialog).getByText("Joining can't be undone with a button")).toBeInTheDocument();
    expect(within(dialog).getByText(/Back up the database first/)).toBeInTheDocument();
    expect(sent).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Join" }));
    expect(await screen.findByText("Queued to be joined.")).toBeInTheDocument();
    expect(sent).toEqual([{ revision: "r1" }]);
    expect(await screen.findByText("Joining is waiting to start.")).toBeInTheDocument();

    await work();
    expect(await screen.findByText(/^Joining finished\./)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Show" }), "joined");
    const done = await card(0);
    expect(within(done).getByText(/^Joined .+\.$/)).toBeInTheDocument();
    expect(within(done).getByRole("region", { name: "Joins it" })).toHaveTextContent("Joined into it");
    expect(within(done).queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks more before joining a pair that is left apart", async () => {
    const sent = sentJoins();
    await renderApp("/admin/metadata?tab=joins&state=held");
    await userEvent.click(within(await card(1)).getByRole("button", { name: /^Join anyway:/ }));
    const dialog = await screen.findByRole("dialog", { name: "Join in spite of the reasons against it?" });
    const confirm = within(dialog).getByRole("button", { name: "Join anyway" });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText(/get mixed up/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /they are the same title/ }));
    await userEvent.click(confirm);
    await waitFor(() => expect(sent).toEqual([{ revision: "r1", force: true }]));
  });

  it("shows a changed pair anew and asks again, without sending by itself", async () => {
    const sent = sentJoins();
    await renderApp("/admin/metadata?tab=joins&state=safe");
    await userEvent.click(within(await card(0)).getByRole("button", { name: /^Join:/ }));
    const dialog = await screen.findByRole("dialog", { name: "Join these two titles?" });
    Object.assign(pair(0), { revision: "r2", reasons: ["hides_work"] });
    await userEvent.click(within(dialog).getByRole("button", { name: "Join" }));
    // It now has a reason against it, so it left the list shown; the dialog still has it.
    const again = await screen.findByRole("dialog", { name: "Join in spite of the reasons against it?" });
    expect(within(again).getByText("This pair changed since you looked")).toBeInTheDocument();
    expect(within(again).getByText(/would no longer see it/)).toBeInTheDocument();
    expect(within(again).getByRole("button", { name: "Join anyway" })).toBeDisabled();
    expect(sent).toHaveLength(1);
    await userEvent.click(within(again).getByRole("checkbox"));
    await userEvent.click(within(again).getByRole("button", { name: "Join anyway" }));
    await waitFor(() => expect(sent[1]).toEqual({ revision: "r2", force: true }));
  });

  it("says when a pair is gone", async () => {
    await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(within(await card(0)).getByRole("button", { name: /^Join:/ }));
    const dialog = await screen.findByRole("dialog");
    db().joins.shift();
    await userEvent.click(within(dialog).getByRole("button", { name: "Join" }));
    expect(await screen.findByText("This pair isn't listed any more. Nothing was joined.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("joins all safe pairs, with the number and the list's time", async () => {
    const sent = sentJoins();
    await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(await screen.findByRole("button", { name: "Join all safe (2)" }));
    const dialog = await screen.findByRole("dialog", { name: "Join all 2 safe pairs?" });
    expect(within(dialog).getByText(/Back up the database first/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Join 2 pairs" }));
    expect(await screen.findByText("2 pairs queued to be joined.")).toBeInTheDocument();
    expect(sent).toEqual([{ found_before: expect.any(String) }]);
    await act(async () => {
      tickJoins(db());
      tickJoins(db());
    });
    expect(await screen.findByText("Joining: 1 of 2 pairs.")).toBeInTheDocument();
    await work();
    expect(await screen.findByText(/^Joining finished\./)).toBeInTheDocument();
    expect(db().joins.filter((j) => j.state === "joined")).toHaveLength(2);
  });

  it("says why a task failed and why a pair was left", async () => {
    Object.assign(pair(0), { problem: "failed" });
    server.use(
      http.post(mockUrl("/system/joins/join-safe"), () =>
        HttpResponse.json({ queued: 1, task_id: "t-failed" }, { status: 202 }),
      ),
      http.get(mockUrl("/tasks/t-failed"), () =>
        HttpResponse.json({ id: "t-failed", state: "failed", last_error: "joins: one of the works is in use" }),
      ),
    );
    await renderApp("/admin/metadata?tab=joins");
    expect(within(await card(0)).getByText("Joining it failed. The server's log says why.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Join all safe (2)" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Join 2 pairs" }));
    expect(await screen.findByText("Joining failed.")).toBeInTheDocument();
    expect(screen.getByText("joins: one of the works is in use")).toBeInTheDocument();
  });

  it("offers a pair again when the task that was to join it gave up", async () => {
    const task = askJoins(db(), [pair(0)]);
    Object.assign(task, { state: "failed", last_error: "joins: one of the works is in use" });
    await renderApp("/admin/metadata?tab=joins&state=queued");
    const stuck = await card(0);
    expect(await within(stuck).findByText("Not joined: the task that was to join it stopped.")).toBeInTheDocument();
    expect(screen.getByText("Joining failed.")).toBeInTheDocument();
    await userEvent.click(within(stuck).getByRole("button", { name: /^Join:/ }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Join" }));
    expect(await screen.findByText("Joining is waiting to start.")).toBeInTheDocument();
  });

  it("keeps a pair apart and takes that back", async () => {
    await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(within(await card(0)).getByRole("button", { name: /^Keep apart:/ }));
    await waitFor(() => expect(within(pairs()).getAllByRole("article")).toHaveLength(2));
    expect(pair(0).state).toBe("apart");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Show" }), "apart");
    await userEvent.click(within(await card(0)).getByRole("button", { name: /^Stop keeping apart:/ }));
    await waitFor(() => expect(pair(0).state).toBe("found"));
  });

  it("asks before turning automatic joining on, not off", async () => {
    await renderApp("/admin/metadata?tab=joins");
    const toggle = await screen.findByRole("switch", { name: "Join safe pairs automatically" });
    await waitFor(() => expect(toggle).toBeEnabled());
    await userEvent.click(toggle);
    const dialog = await screen.findByRole("dialog", { name: "Join safe pairs automatically?" });
    expect(within(dialog).getByText(/Back up the database first/)).toBeInTheDocument();
    expect(db().joinAutomatic).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(db().joinAutomatic).toBe(true);
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("links to and from the duplicate catalogue entries", async () => {
    const { router } = await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(await screen.findByRole("link", { name: "Duplicates" }));
    await userEvent.click(await screen.findByRole("link", { name: "Joins" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: "joins" }));
  });
});
