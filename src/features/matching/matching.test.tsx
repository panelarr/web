// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { CATALOG } from "@/mocks/catalog";
import { db, resetDb } from "@/mocks/db";
import { MATCHING, takeEntry } from "@/mocks/entry-matches";
import { emit } from "@/mocks/events";
import { tickJoins } from "@/mocks/joins";
import { mockUrl, problem } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const entry = CATALOG[0];
if (!entry) throw new Error("no catalogue");
const work = (id: string) => db().works.find((w) => w.id === id);
const alone = () => work(MATCHING.alone)?.title ?? "";
/** Back to the admin after acting as somebody else. */
const resetSession = () => {
  db().currentUserId = db().users.find((u) => u.role === "admin")?.id;
};

beforeEach(() => resetDb("matching"));

/** Opens Match on a series' page and picks the entry with this title from the search. */
async function pick(title: string) {
  await userEvent.click(await screen.findByRole("button", { name: "Match" }));
  const dialog = await screen.findByRole("dialog", { name: "Match to the catalogue" });
  const box = within(dialog).getByRole("searchbox", { name: "Search the catalogue" });
  await userEvent.clear(box);
  await userEvent.type(box, title);
  const results = await within(dialog).findByRole("list", { name: "Catalogue results" });
  await userEvent.click(await within(results).findByRole("button", { name: `Choose ${title}` }));
  return screen.findByRole("dialog", { name: "What this match does" });
}

/** An entry nobody has here. */
const free = () => CATALOG[3]?.title ?? "";

describe("matching a series without metadata", () => {
  it("says nothing is joined, then matches in place", async () => {
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    expect(await within(dialog).findByText(/No two series are joined/)).toBeInTheDocument();
    expect(work(MATCHING.alone)?.unmatched).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Match" }));
    expect(await screen.findByRole("heading", { level: 1, name: free() })).toBeInTheDocument();
    expect(await screen.findByText(/^Matched to the catalogue on/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Match" })).not.toBeInTheDocument();
    expect(work(MATCHING.alone)?.entry_id).not.toBe("");
  });

  it("says a join can't be undone before joining, and the old address follows", async () => {
    const { router } = await renderApp(`/works/${MATCHING.twin}`);
    const possible = await screen.findByRole("region", { name: "Possible match" });
    await userEvent.click(within(possible).getByRole("button", { name: "Review match" }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    expect(await within(dialog).findByText("This joins two series and can't be undone")).toBeInTheDocument();
    // Opened on the match, the focus starts on the heading, not on "Other entries".
    const heading = within(dialog).getByRole("heading", { name: "What this match does" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(dialog).toHaveTextContent(`becomes part of “${entry.title}”, which stays`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Join the two" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    while (tickJoins(db()));
    emit("work.joined", { work_id: MATCHING.twin, into: MATCHING.there });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/works/${MATCHING.there}`), { timeout: 3000 });
  });

  it("doesn't keep the buttons over an admin's decision, whose message is at the top at large text", async () => {
    resetDb("matching-fixer");
    // Held, and with no series to join yet: the message only says the match may join two series.
    server.use(
      http.get(mockUrl("/works/{work_id}/entry/preview"), () =>
        HttpResponse.json({
          entry: {
            id: entry.id,
            title: entry.title,
            content_rating: entry.content_rating,
            genres: entry.genres,
            attribution: entry.attribution,
          },
          outcome: "held",
          revision: "held-without-join",
        }),
      ),
    );
    await renderApp(`/works/${MATCHING.twin}`);
    await userEvent.click(await screen.findByRole("button", { name: "Review match" }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    expect(await within(dialog).findByText("An admin has to decide")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("this may join two series");
    // Pinned, the footer would cover the message when the text is large; here it scrolls with it.
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).not.toHaveClass("sticky");
  });

  it("lets a fixer join, and leaves an unclear case to an admin without saying why", async () => {
    resetDb("matching-fixer");
    // Two different series of one source: the join is held.
    const mine = db().matching[MATCHING.twin]?.find((row) => row.attached);
    const theirs = db().matching[MATCHING.there]?.find((row) => row.attached);
    const other = db().matching[MATCHING.there]?.find((row) => row.source.id === mine?.source.id);
    if (!mine?.attached || !theirs?.attached || !other) throw new Error("not seeded");
    other.attached = { ...theirs.attached, source_id: mine.source.id, key: "/series/other" };
    await renderApp(`/works/${MATCHING.twin}`);
    await userEvent.click(await screen.findByRole("button", { name: "Review match" }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    expect(await within(dialog).findByText("An admin has to decide")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("can't be undone");
    expect(dialog).not.toHaveTextContent("chapter 5");
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Ask an admin" }));
    expect(await screen.findByText("Waiting for an admin")).toBeInTheDocument();
    expect(work(MATCHING.twin)?.unmatched).toBe(true);
    expect(db().joins).toMatchObject([{ state: "found", reasons: ["different_series"] }]);

    await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("counts as not this series");
    await userEvent.click(within(question).getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(screen.queryByText("Waiting for an admin")).not.toBeInTheDocument());
    expect(db().joins).toEqual([]);
  });

  it("doesn't take a match back that was made while somebody meant to withdraw it", async () => {
    const id = CATALOG[3]?.id ?? "";
    db().entryRequests[MATCHING.alone] = { entry_id: id, asked_at: "2026-12-01T00:00:00Z", state: "waiting" };
    await renderApp(`/works/${MATCHING.alone}`);
    await userEvent.click(await screen.findByRole("button", { name: "Decline" }));
    const question = await screen.findByRole("alertdialog");
    const found = work(MATCHING.alone);
    if (found) takeEntry(db(), found, id, false);
    await userEvent.click(within(question).getByRole("button", { name: "Decline" }));
    expect(await screen.findByText("That changed meanwhile: nothing was done.")).toBeInTheDocument();
    expect(work(MATCHING.alone)?.entry_id).toBe(id);
  });

  it("shows what changed when the server refuses, and sends nothing by itself", async () => {
    let sent = 0;
    server.use(
      http.put(mockUrl("/works/{work_id}/entry"), () => {
        sent++;
        return problem(409, "match_changed", "Changed", "something changed since the preview");
      }),
    );
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    await userEvent.click(await within(dialog).findByRole("button", { name: "Match" }));
    expect(await within(dialog).findByText(/Something changed since you looked/)).toBeInTheDocument();
    expect(sent).toBe(1);
  });

  it("finds out after a lost reply that the server did it", async () => {
    server.use(
      http.put(
        mockUrl("/works/{work_id}/entry"),
        async ({ request }) => {
          const { entry_id } = (await request.json()) as { entry_id: string };
          const found = work(MATCHING.alone);
          if (found) takeEntry(db(), found, entry_id, false);
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    const title = alone();
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    await userEvent.click(await within(dialog).findByRole("button", { name: "Match" }));
    expect(await screen.findByText(`“${title}” is matched to “${free()}”.`)).toBeInTheDocument();
  });

  it("remembers that an entry isn't the series", async () => {
    await renderApp(`/works/${MATCHING.twin}`);
    const possible = await screen.findByRole("region", { name: "Possible match" });
    await userEvent.click(within(possible).getByRole("button", { name: "Not this one" }));
    await waitFor(() => expect(db().entryRejected[MATCHING.twin]).toContain(entry.id));
    await userEvent.click(screen.getByRole("button", { name: "Match" }));
    const rejected = await screen.findByRole("region", { name: "Marked as not this series" });
    await userEvent.click(within(rejected).getByRole("button", { name: `Suggest ${entry.title} again` }));
    await waitFor(() => expect(db().entryRejected[MATCHING.twin]).toEqual([]));
  });

  it("shows an automatic match with its undo, and takes it back", async () => {
    const found = work(MATCHING.alone);
    if (!found) throw new Error("not seeded");
    const title = alone();
    takeEntry(db(), found, CATALOG[3]?.id ?? "", true);
    await renderApp(`/works/${MATCHING.alone}`);
    expect(await screen.findByText(/by itself on/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Take back the match" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).not.toHaveTextContent("Others added it");
    await userEvent.click(within(question).getByRole("button", { name: "Take it back" }));
    expect(await screen.findByRole("heading", { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText("No metadata")).toBeInTheDocument();
  });

  it("warns an admin what forcing it back does to the others who added it", async () => {
    const found = work(MATCHING.alone);
    if (!found) throw new Error("not seeded");
    takeEntry(db(), found, CATALOG[3]?.id ?? "", false);
    const reader = db().users.find((u) => u.username === "reader");
    db().library.push({
      user_id: reader?.id ?? "",
      work_id: found.id,
      added_at: "2026-12-01T00:00:00Z",
      new_chapters: 0,
      auto_download: false,
    });
    await renderApp(`/works/${MATCHING.alone}`);
    await userEvent.click(await screen.findByRole("button", { name: "Take back the match" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("They keep it in their library");
    await userEvent.click(within(question).getByRole("button", { name: "Take it back" }));
    await waitFor(() => expect(work(MATCHING.alone)?.unmatched).toBe(true));
  });

  it("has an admin tick that they compared before overriding a reason against it", async () => {
    // Somebody follows it whose limit is below the entry's rating.
    const reader = db().users.find((u) => u.username === "reader");
    db().library.push({
      user_id: reader?.id ?? "",
      work_id: MATCHING.alone,
      added_at: "2026-12-01T00:00:00Z",
      new_chapters: 0,
      auto_download: false,
    });
    const adult = CATALOG[5];
    if (!adult) throw new Error("no catalogue");
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(adult.title);
    const anyway = await within(dialog).findByRole("button", { name: "Match anyway" });
    expect(dialog).toHaveTextContent("would no longer see it");
    expect(anyway).toBeDisabled();
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(anyway);
    await waitFor(() => expect(work(MATCHING.alone)?.entry_id).toBe(adult.id));
  });

  it("lists what waits for the admin, with a side that has no metadata, and decides it", async () => {
    const id = CATALOG[3]?.id ?? "";
    db().entryRequests[MATCHING.alone] = { entry_id: id, asked_at: "2026-12-01T00:00:00Z", state: "waiting" };
    // The other one waits as a pair of works.
    const reader = db().users.find((u) => u.username === "reader");
    if (!reader) throw new Error("no reader");
    const mine = db().matching[MATCHING.twin]?.find((row) => row.attached)?.source.id;
    const other = db().matching[MATCHING.there]?.find((row) => row.source.id === mine);
    const theirs = db().matching[MATCHING.there]?.find((row) => row.attached)?.attached;
    if (other && theirs && mine) other.attached = { ...theirs, source_id: mine, key: "/series/other" };
    db().currentUserId = reader.id;
    Object.assign(reader.grants, { may_manage_matches: true, all_sources: true });
    const { setEntry, previewEntry, isRefusal } = await import("@/mocks/entry-matches");
    const twin = work(MATCHING.twin);
    if (!twin) throw new Error("not seeded");
    const plan = previewEntry(db(), reader, twin, entry.id);
    if (isRefusal(plan)) throw new Error(plan.detail);
    setEntry(db(), reader, twin, { entry_id: entry.id, revision: plan.revision });
    resetSession();

    await renderApp("/admin/metadata?tab=joins");
    const pairs = await screen.findByRole("list", { name: "Pairs of titles" });
    expect(within(pairs).getByText("No metadata")).toBeInTheDocument();
    const waiting = await screen.findByRole("region", { name: "Matches waiting for you" });
    await userEvent.click(within(waiting).getByRole("button", { name: `Review: ${alone()}` }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    await userEvent.click(await within(dialog).findByRole("button", { name: "Match" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Matches waiting for you" })).not.toBeInTheDocument(),
    );
    expect(work(MATCHING.alone)?.entry_id).toBe(id);
  });

  it("offers no matching to somebody who may not fix matches", async () => {
    resetDb("matching-fixer");
    const reader = db().users.find((u) => u.username === "reader");
    if (reader) reader.grants.may_manage_matches = false;
    await renderApp(`/works/${MATCHING.twin}`);
    await screen.findByText("No metadata");
    expect(screen.queryByRole("button", { name: "Match" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Possible match" })).not.toBeInTheDocument();
  });
});

/** Somebody follows the series whose limit is below the entry's rating: a reason only an admin may override. */
function hidden() {
  const reader = db().users.find((u) => u.username === "reader");
  db().library.push({
    user_id: reader?.id ?? "",
    work_id: MATCHING.alone,
    added_at: "2026-12-01T00:00:00Z",
    new_chapters: 0,
    auto_download: false,
  });
  const adult = CATALOG[5];
  if (!adult) throw new Error("no catalogue");
  return adult;
}

/** Opens a forced match and ticks that the two were compared. */
async function ticked(title: string) {
  const dialog = await pick(title);
  await userEvent.click(await within(dialog).findByRole("checkbox"));
  const anyway = within(dialog).getByRole("button", { name: "Match anyway" });
  expect(anyway).toBeEnabled();
  return { dialog, anyway };
}

describe("what has to be read before confirming", () => {
  it("doesn't carry a tick over to a newer preview", async () => {
    const adult = hidden();
    const { queryClient } = await renderApp(`/works/${MATCHING.alone}`);
    const { dialog, anyway } = await ticked(adult.title);
    const found = work(MATCHING.alone);
    if (found) found.title = "Renamed Meanwhile";
    await act(() => queryClient.refetchQueries({ queryKey: ["get", "/works/{work_id}/entry/preview"] }));
    await waitFor(() => expect(within(dialog).getByRole("checkbox")).not.toBeChecked());
    expect(anyway).toBeDisabled();
  });

  it("clears the tick after a confirmation that got no answer, and leaves what was read", async () => {
    let reads = 0;
    const count = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname.endsWith("/entry/preview")) reads++;
    };
    server.events.on("request:start", count);
    const adult = hidden();
    server.use(http.put(mockUrl("/works/{work_id}/entry"), () => HttpResponse.error(), { once: true }));
    await renderApp(`/works/${MATCHING.alone}`);
    const { dialog, anyway } = await ticked(adult.title);
    await userEvent.click(anyway);
    expect(await within(dialog).findByText(/No answer from the server/)).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    expect(anyway).toBeDisabled();
    expect(reads).toBe(1);
    server.events.removeListener("request:start", count);
  });

  it("doesn't take the second press of a double tap for a confirmation", async () => {
    let sent = 0;
    server.use(
      http.put(mockUrl("/works/{work_id}/entry"), () => {
        sent++;
        return HttpResponse.error();
      }),
    );
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    const confirm = await within(dialog).findByRole("button", { name: "Match" });
    const at = (target: Element) => ({ target, coords: { clientX: 40, clientY: 300 } });
    // The first press landed elsewhere, where the button then was: the second one isn't an answer.
    await userEvent.pointer([
      { keys: "[MouseLeft]", ...at(within(dialog).getByRole("heading", { name: "What this match does" })) },
      { keys: "[MouseLeft]", ...at(confirm) },
    ]);
    expect(confirm).toBeEnabled();
    expect(sent).toBe(0);
  });

  it("reads the preview again after a refusal, and says that it now joins two series", async () => {
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    expect(await within(dialog).findByText(/No two series are joined/)).toBeInTheDocument();
    const twin = work(MATCHING.twin);
    if (twin) takeEntry(db(), twin, CATALOG[3]?.id ?? "", false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Match" }));
    expect(await within(dialog).findByText("This joins two series and can't be undone")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Join the two" })).toBeInTheDocument();
    // The warning stays above what the refusal said.
    const warning = within(dialog).getByText("This joins two series and can't be undone");
    const said = within(dialog).getByText(/Something changed since you looked/);
    expect(warning.compareDocumentPosition(said)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("keeps what somebody is reading while the page changes under it", async () => {
    let reads = 0;
    const count = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname.endsWith("/entry/preview")) reads++;
    };
    server.events.on("request:start", count);
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(free());
    expect(await within(dialog).findByText(/No two series are joined/)).toBeInTheDocument();
    const found = work(MATCHING.alone);
    if (found) found.title = "Renamed Meanwhile";
    emit("work.updated", { work_id: MATCHING.alone });
    // The page behind has read it again.
    expect(await screen.findByText("Renamed Meanwhile", { selector: "h1" })).toBeInTheDocument();
    expect(reads).toBe(1);
    server.events.removeListener("request:start", count);
  });

  it("tells a fixer that an unclear case may join two series for good", async () => {
    resetDb("matching-fixer");
    const adult = hidden();
    const fixer = db().users.find((u) => u.username === "reader");
    const follower = db().users.find((u) => u.role === "admin");
    if (!fixer || !follower) throw new Error("not seeded");
    fixer.grants.content_rating_ceiling = "pornographic";
    follower.grants.content_rating_ceiling = "safe";
    db().library.push({
      user_id: follower.id,
      work_id: MATCHING.alone,
      added_at: "2026-12-01T00:00:00Z",
      new_chapters: 0,
      auto_download: false,
    });
    await renderApp(`/works/${MATCHING.alone}`);
    const dialog = await pick(adult.title);
    expect(await within(dialog).findByText("An admin has to decide")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("this may join two series, which can't be undone");
  });

  it("says nothing was done when an admin's own decision is lost on the way", async () => {
    // Two different series of one source: the join is held, and was asked for by somebody.
    const mine = db().matching[MATCHING.twin]?.find((row) => row.attached);
    const theirs = db().matching[MATCHING.there]?.find((row) => row.attached);
    const other = db().matching[MATCHING.there]?.find((row) => row.source.id === mine?.source.id);
    if (!mine?.attached || !theirs?.attached || !other) throw new Error("not seeded");
    other.attached = { ...theirs.attached, source_id: mine.source.id, key: "/series/other" };
    db().entryRequests[MATCHING.twin] = { entry_id: entry.id, asked_at: "2026-12-01T00:00:00Z", state: "waiting" };
    server.use(http.put(mockUrl("/works/{work_id}/entry"), () => HttpResponse.error(), { once: true }));
    await renderApp(`/works/${MATCHING.twin}`);
    await userEvent.click(await screen.findByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    await userEvent.click(await within(dialog).findByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Join anyway" }));
    expect(await within(dialog).findByText(/No answer from the server/)).toBeInTheDocument();
    expect(screen.queryByText(/Sent to an admin/)).not.toBeInTheDocument();
  });
});

describe("the admin's list of waiting matches", () => {
  const ask = (workId: string, entryId: string) => {
    db().entryRequests[workId] = { entry_id: entryId, asked_at: "2026-12-01T00:00:00Z", state: "waiting" };
  };
  const list = () => screen.findByRole("region", { name: "Matches waiting for you" });

  it("is read again when the server says something changed", async () => {
    await renderApp("/admin/metadata?tab=joins");
    await screen.findByRole("list", { name: "Pairs of titles" }).catch(() => undefined);
    expect(screen.queryByRole("region", { name: "Matches waiting for you" })).not.toBeInTheDocument();
    ask(MATCHING.alone, CATALOG[3]?.id ?? "");
    emit("work.updated", { work_id: MATCHING.alone });
    expect(await list()).toBeInTheDocument();
  });

  it("keeps the focus on what is left after a match is declined", async () => {
    ask(MATCHING.alone, CATALOG[3]?.id ?? "");
    ask(MATCHING.twin, entry.id);
    await renderApp("/admin/metadata?tab=joins");
    const decline = async (title: string) => {
      await userEvent.click(within(await list()).getByRole("button", { name: `Decline: ${title}` }));
      const question = await screen.findByRole("alertdialog");
      await userEvent.click(within(question).getByRole("button", { name: "Decline" }));
    };
    await decline(alone());
    await waitFor(() => expect(screen.getByRole("heading", { name: "Matches waiting for you" })).toHaveFocus());
    await decline(work(MATCHING.twin)?.title ?? "");
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Show" })).toHaveFocus());
  });

  it("keeps the focus on the page after a match is decided in the dialog", async () => {
    ask(MATCHING.alone, CATALOG[3]?.id ?? "");
    await renderApp("/admin/metadata?tab=joins");
    await userEvent.click(within(await list()).getByRole("button", { name: `Review: ${alone()}` }));
    const dialog = await screen.findByRole("dialog", { name: "What this match does" });
    await userEvent.click(await within(dialog).findByRole("button", { name: "Match" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Show" })).toHaveFocus());
  });
});
