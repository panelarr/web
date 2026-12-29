// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/mocks/db";
import { type ImportFaults, type MockImport, seedImport, seedList, tickImports, WHY_NO_ANSWER } from "@/mocks/imports";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { RESEND } from "./answers";
import { POLL } from "./import-preview";

// Sources that don't answer or are busy: matching again before apply, asking for them again
// after it, sending busy choices again, and choosing for a series without metadata.

const adminId = () => db().users.find((u) => u.role === "admin")?.id as string;
const faults = (more: Partial<ImportFaults>) => {
  db().importFaults = { unanswered: [], silent: [], stillSilent: [], busy: 0, ...more };
};
const found = (id: string) => db().imports.find((i) => i.import.id === id) as MockImport;

function finish() {
  act(() => {
    for (let i = 0; i < 20; i++) tickImports(db());
  });
}

/** A backup's import that is applied already. */
function applied(more: Partial<ImportFaults> = {}) {
  faults(more);
  const created = seedImport(db(), adminId());
  const imp = found(created.id);
  imp.import.state = "applying";
  act(() => {
    for (let i = 0; i < 20; i++) tickImports(db());
  });
  return created;
}

const delays = RESEND.delays;
const poll = POLL.ms;
beforeEach(() => {
  RESEND.delays = [20, 20, 20, 20];
});
afterEach(() => {
  RESEND.delays = delays;
  POLL.ms = poll;
});

/** The calls made to a path, with their bodies. */
function watch(suffix: string) {
  const bodies: unknown[] = [];
  server.events.on("request:start", async ({ request }) => {
    if (request.method === "POST" && new URL(request.url).pathname.endsWith(suffix)) {
      bodies.push(
        await request
          .clone()
          .json()
          .catch(() => undefined),
      );
    }
  });
  return bodies;
}

describe("matching a backup again", () => {
  it("is offered for the series a source didn't answer for, says how many, and asks only those", async () => {
    const created = seedImport(db(), adminId());
    const row = found(created.id).items[33];
    if (row) Object.assign(row, { message: WHY_NO_ANSWER, source_unanswered: true });
    const calls = watch("/rematch");
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    expect(await screen.findByText(/A source didn't answer for 1 of them/)).toHaveTextContent(
      "Match again asks about that one only; your library changes when you apply.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Match again (1)" }));
    await waitFor(() => expect(calls).toEqual([{ outcomes: ["needs_choice"] }]));
    finish();
    await waitFor(() => expect(screen.getByRole("tab", { name: /Needs a choice/ })).toHaveTextContent("1"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Match again/ })).not.toBeInTheDocument());
  });

  it("says so when the source still doesn't answer", async () => {
    faults({ stillSilent: [33] });
    const created = seedImport(db(), adminId());
    const row = found(created.id).items[33];
    if (row) Object.assign(row, { message: WHY_NO_ANSWER, source_unanswered: true });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await userEvent.click(await screen.findByRole("button", { name: "Match again (1)" }));
    await waitFor(() => expect(found(created.id).import.state).toBe("previewing"));
    finish();
    expect(await screen.findByText(/Matched again, but no source answered: 1 series still has/)).toBeInTheDocument();
  });

  it("says so when the source answered", async () => {
    const created = seedImport(db(), adminId());
    const row = found(created.id).items[33];
    if (row) Object.assign(row, { message: WHY_NO_ANSWER, source_unanswered: true });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await userEvent.click(await screen.findByRole("button", { name: "Match again (1)" }));
    await waitFor(() => expect(found(created.id).import.state).toBe("previewing"));
    finish();
    expect(await screen.findByText(/Matched again: every source asked has answered/)).toBeInTheDocument();
  });

  it("goes by the server's count, whatever the rows say", async () => {
    const created = seedImport(db(), adminId());
    const row = found(created.id).items[33];
    if (row) Object.assign(row, { message: "worded in a new way", source_unanswered: true });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    expect(await screen.findByRole("button", { name: "Match again (1)" })).toBeInTheDocument();
  });

  it("isn't offered while the import is applying, whatever the count says", async () => {
    const created = seedImport(db(), adminId());
    const imp = found(created.id);
    Object.assign(imp.items[33] as object, { source_unanswered: true });
    imp.import.state = "applying";
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await screen.findByRole("list", { name: "Series" });
    expect(screen.queryByRole("button", { name: /Match again/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/A source didn't answer for/)).not.toBeInTheDocument();
  });

  it("isn't offered when every source answered", async () => {
    const created = seedImport(db(), adminId());
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await screen.findByRole("list", { name: "Series" });
    expect(screen.queryByRole("button", { name: /Match again/ })).not.toBeInTheDocument();
  });
});

describe("series imported without their source", () => {
  const panel = () => screen.findByRole("region", { name: "Without their source" });

  it("says how many and which, asks again, and says what is still open", async () => {
    const created = applied({ silent: [0, 1, 2], stillSilent: [2] });
    await renderApp(`/settings/imports/${created.id}`);
    const section = await panel();
    expect(section).toHaveTextContent("3 series imported without their source");
    expect(screen.queryByRole("list", { name: "Series without their source" })).not.toBeInTheDocument();
    await userEvent.click(within(section).getByRole("button", { name: "Show which" }));
    const which = await screen.findByRole("list", { name: "Series without their source" });
    expect(within(which).getAllByRole("listitem")).toHaveLength(3);
    expect(within(which).getByRole("link", { name: "Open Harbor Lights" })).toBeInTheDocument();

    await userEvent.click(within(section).getByRole("button", { name: "Ask the sources again" }));
    expect(await screen.findByText("Asking the sources again")).toBeInTheDocument();
    expect(screen.getByText("0 of 3 series asked")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop asking" })).toBeInTheDocument();
    finish();
    await waitFor(() =>
      expect(screen.getByText("Asked again: 2 no longer wait, 1 series still does. Try again later.")).toBeVisible(),
    );
    expect(await panel()).toHaveTextContent("1 series imported without its source");

    await userEvent.click(screen.getByRole("button", { name: "Ask the sources again" }));
    await screen.findByText("Asking the sources again");
    finish();
    await waitFor(() =>
      expect(screen.getByText("Asked again: the series no longer waits for its source.")).toBeVisible(),
    );
    expect(screen.queryByRole("button", { name: "Ask the sources again" })).not.toBeInTheDocument();
  });

  it("can be stopped, and offers asking rather than resuming", async () => {
    const created = applied({ silent: [0, 1] });
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Ask the sources again" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop asking" }));
    await waitFor(() => expect(screen.getByText(/Asking was stopped/)).toBeVisible());
    expect(screen.getByRole("button", { name: "Ask the sources again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Resume import" })).not.toBeInTheDocument();
  });

  it("shows why asking didn't start", async () => {
    const created = applied({ silent: [0] });
    server.use(
      http.post(mockUrl("/me/imports/{id}/attach"), () =>
        HttpResponse.json(
          { type: "about:blank", title: "Not allowed", status: 422, code: "not_allowed", detail: "no rights" },
          { status: 422, headers: { "Content-Type": "application/problem+json" } },
        ),
      ),
    );
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Ask the sources again" }));
    expect(await within(await panel()).findByText("no rights")).toBeInTheDocument();
  });

  it("says why when asking started somewhere else first", async () => {
    const created = applied({ silent: [0] });
    await renderApp(`/settings/imports/${created.id}`);
    const button = await screen.findByRole("button", { name: "Ask the sources again" });
    // Another tab got there first.
    const imp = found(created.id);
    imp.import.state = "applying";
    imp.asking = [0];
    await userEvent.click(button);
    expect(await screen.findByText(/This import is running already, started somewhere else/)).toBeInTheDocument();
    expect(await screen.findByText("Asking the sources again")).toBeInTheDocument();
  });

  it("stops saying Asking once the import was removed somewhere else", async () => {
    POLL.ms = 20;
    const created = applied({ silent: [0] });
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Ask the sources again" }));
    await screen.findByText("Asking the sources again");
    // No event says so.
    db().imports = [];
    expect(await screen.findByText("No such import.")).toBeInTheDocument();
    expect(screen.queryByText("Asking the sources again")).not.toBeInTheDocument();
  });

  it("keeps the page when a background read fails, and reads on once it works", async () => {
    POLL.ms = 20;
    const created = applied({ silent: [0] });
    let down = false;
    let reads = 0;
    server.use(
      http.get(mockUrl("/me/imports/{id}"), () => {
        reads++;
        return down
          ? HttpResponse.json(
              { type: "about:blank", title: "Down", status: 500, code: "internal", detail: "The server is down." },
              { status: 500, headers: { "Content-Type": "application/problem+json" } },
            )
          : undefined;
      }),
    );
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Ask the sources again" }));
    await screen.findByText("Asking the sources again");
    down = true;
    await waitFor(() => expect(reads).toBeGreaterThan(2));
    // Let the failed reads render, then check the page still stands.
    await new Promise((d) => setTimeout(d, 200));
    // The page itself stays (its state line, not a toast that may still say it).
    expect(screen.getByTestId("import-state")).toBeInTheDocument();
    down = false;
    const before = reads;
    await waitFor(() => expect(reads).toBeGreaterThan(before + 1));
  });

  it("reads a running import no more once it is gone", async () => {
    POLL.ms = 20;
    const created = applied({ silent: [0] });
    let reads = 0;
    server.events.on("request:start", ({ request }) => {
      if (request.method === "GET" && new URL(request.url).pathname.endsWith(`/me/imports/${created.id}`)) reads++;
    });
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Ask the sources again" }));
    await screen.findByText("Asking the sources again");
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    db().imports = [];
    expect(await screen.findByText("No such import.")).toBeInTheDocument();
    await new Promise((done) => setTimeout(done, 60));
    const settled = reads;
    await new Promise((done) => setTimeout(done, 150));
    expect(reads).toBe(settled);
  });

  it("is nothing a list shows", async () => {
    const created = seedList(db(), adminId());
    await renderApp(`/settings/imports/${created.id}`);
    await screen.findByRole("list", { name: "Titles" });
    expect(screen.queryByRole("region", { name: "Without their source" })).not.toBeInTheDocument();
  });
});

describe("choices a busy source refused", () => {
  /** On the Needs a choice tab of an applied import, picks both and adds them. */
  async function addBoth(busy: number) {
    const created = applied();
    faults({ busy });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const rows = await screen.findByRole("list", { name: "Series" });
    for (const row of within(rows).getAllByRole("listitem")) {
      await userEvent.click(within(row).getByRole("radio", { name: /Glass Sea/ }));
    }
    await userEvent.click(screen.getByRole("button", { name: "Add 2 series to library" }));
    return created;
  }
  const results = (id: string) => [33, 34].map((idx) => found(id).items[idx]?.result);

  it("are sent again until they get through", async () => {
    const calls = watch("/items/resolve");
    RESEND.delays = [200, 200, 200, 200];
    const created = await addBoth(2);
    expect(await screen.findByText(/A source is busy: sending 2 answers again/)).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Sending answers again" })).toBeInTheDocument();
    await waitFor(() => expect(results(created.id)).toEqual(["applied", "applied"]), { timeout: 3000 });
    expect(calls).toHaveLength(3);
    await waitFor(() => expect(screen.queryByText(/A source is busy/)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("are given up after a few rounds, say why, and go again at once with Try again", async () => {
    const calls = watch("/items/resolve");
    const created = await addBoth(5);
    const bar = await screen.findByRole("region", { name: "Your answers" });
    await within(bar).findByText("2 answers couldn't be saved", {}, { timeout: 3000 });
    // One reason for both, listed once.
    expect(within(bar).getAllByText(/The source stayed busy\./)).toHaveLength(1);
    expect(calls).toHaveLength(5);
    await userEvent.click(within(bar).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(results(created.id)).toEqual(["applied", "applied"]));
    expect(calls).toHaveLength(6);
  });

  it("can be stopped", async () => {
    const calls = watch("/items/resolve");
    RESEND.delays = [60_000];
    const created = await addBoth(9);
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    const bar = screen.getByRole("region", { name: "Your answers" });
    expect(await within(bar).findByText("2 answers couldn't be saved")).toBeInTheDocument();
    expect(within(bar).getAllByText(/you stopped sending it again/)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(results(created.id)).toEqual([undefined, undefined]);
    expect(bar).toHaveFocus();
  });

  it("say Stopping while the call under way finishes", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let calls = 0;
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/resolve"), async () => {
        // The first call finds the source busy; the one sent again is held.
        if (++calls > 1) await gate;
        return undefined;
      }),
    );
    await addBoth(9);
    await waitFor(() => expect(calls).toBe(2));
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    const bar = screen.getByRole("region", { name: "Your answers" });
    expect(within(bar).getByRole("status")).toHaveTextContent("Stopping…");
    expect(within(bar).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    release();
    expect(await within(bar).findByText("2 answers couldn't be saved")).toBeInTheDocument();
    expect(within(bar).queryByText("Stopping…")).not.toBeInTheDocument();
  });

  it("say the series may be in the library after a lost reply, and that it is when skipped then", async () => {
    const created = applied();
    let offline = true;
    server.use(
      http.get(mockUrl("/me/imports/{id}/items"), () => (offline ? HttpResponse.error() : undefined)),
      http.post(
        mockUrl("/me/imports/{id}/items/resolve"),
        () => {
          Object.assign(found(created.id).items[33] as object, {
            outcome: "ready",
            result: "applied",
            entry_id: "ent_1014",
            candidates: [],
          });
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    offline = false;
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    const rows = await screen.findByRole("list", { name: "Series" });
    const first = within(rows).getAllByRole("listitem")[0] as HTMLElement;
    await userEvent.click(within(first).getByRole("radio", { name: /Glass Sea/ }));
    offline = true;
    await userEvent.click(screen.getByRole("button", { name: "Add 1 series to library" }));
    expect(await within(first).findByText(/the series may be in your library/)).toBeInTheDocument();
    offline = false;
    await userEvent.click(within(first).getByRole("radio", { name: "Skip" }));
    await userEvent.click(screen.getByRole("button", { name: "Save answers" }));
    expect(
      await within(first).findByText("It's in your library already, so that answer wasn't saved."),
    ).toBeInTheDocument();
    expect(within(first).getByText(/It's in your library now/)).toBeInTheDocument();
    expect(within(first).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("lock a row while its call runs, and once the series was added", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/resolve"), async () => {
        await gate;
        return undefined;
      }),
    );
    await addBoth(0);
    const rows = screen.getByRole("list", { name: "Series" });
    const skips = () => within(rows).getAllByRole("radio", { name: "Skip" });
    await waitFor(() => expect(skips()[0]).toBeDisabled());
    expect(within(rows).getAllByText("Being sent: it can be changed once that's done.")).toHaveLength(2);
    release();
    await waitFor(() => expect(within(rows).getAllByText(/It's in your library now/)).toHaveLength(2));
    // The rows were read before the series was added: they have no count of its chapters.
    expect(within(rows).queryByText(/chapters? placed/)).not.toBeInTheDocument();
    expect(skips()[0]).toBeDisabled();
    expect(within(rows).queryByRole("button", { name: /Choose the work for/ })).not.toBeInTheDocument();
  });

  it("are not sent again once you sign out, while the server is still at it", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let signedOut = () => {};
    const logout = new Promise<void>((done) => {
      signedOut = done;
    });
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/resolve"), async () => {
        await gate;
        return undefined;
      }),
      http.post(mockUrl("/auth/logout"), async () => {
        await logout;
        return undefined;
      }),
    );
    const calls = watch("/items/resolve");
    await addBoth(9);
    const router = screen.getByRole("list", { name: "Series" });
    await userEvent.click(screen.getByRole("link", { name: "More" }));
    await userEvent.click(await within(screen.getByRole("main")).findByRole("button", { name: "Sign out" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sign out" }));
    // The call that was out comes back busy: without the stop it would go again in 20 ms.
    release();
    await act(() => new Promise((done) => setTimeout(done, 200)));
    expect(calls).toHaveLength(1);
    expect(router).not.toBeInTheDocument();
    signedOut();
  });

  it("include one made in the dialog", async () => {
    const created = applied();
    faults({ busy: 1 });
    await renderApp(`/settings/imports/${created.id}?outcome=needs_choice`);
    await userEvent.click((await screen.findAllByRole("button", { name: /Choose the work for/ }))[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Choose Glass Sea" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(found(created.id).items[33]?.result).toBe("applied"), { timeout: 3000 });
  });
});

describe("a series without metadata", () => {
  function bare() {
    const created = seedImport(db(), adminId());
    const row = found(created.id).items[0];
    if (row) {
      delete row.entry_id;
      row.work_id = "0f3c5d2e-7a10-4b6c-9d1e-100000000999";
    }
    return created;
  }
  async function change() {
    await userEvent.click(await screen.findByRole("button", { name: "Change the work for Harbor Lights" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.clear(within(dialog).getByRole("searchbox"));
    await userEvent.type(within(dialog).getByRole("searchbox"), "Glass");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose Glass Sea" }));
    return dialog;
  }

  it("says before Don't import that it can't be taken back", async () => {
    const created = bare();
    const calls = watch("/items/0/resolve");
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Don't import Harbor Lights" }));
    const question = await screen.findByRole("alertdialog");
    expect(question).toHaveTextContent("this can't be taken back in this import");
    await userEvent.click(within(question).getByRole("button", { name: "Keep it" }));
    expect(calls).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Don't import Harbor Lights" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Don't import" }));
    await waitFor(() => expect(calls).toEqual([{ skip: true }]));
    expect(await screen.findByText(/This import can't put it back there/)).toBeInTheDocument();
  });

  it.each([
    ["confirming the question", true],
    ["pressing it, where nothing is asked", false],
  ])("keeps the focus on the row after Don't import: %s", async (_, asks) => {
    const created = asks ? bare() : seedImport(db(), adminId());
    await renderApp(`/settings/imports/${created.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Don't import Harbor Lights" }));
    if (asks) {
      const question = await screen.findByRole("alertdialog");
      await userEvent.click(within(question).getByRole("button", { name: "Don't import" }));
    }
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await screen.findAllByRole("button", { name: /Import Harbor Lights after all|Change the work for Harbor Lights/ });
    await waitFor(() => expect(document.activeElement).toHaveTextContent("Harbor Lights"));
    expect(document.activeElement?.tagName).toBe("DIV");
  });

  it("takes a catalogue entry in one call", async () => {
    const created = bare();
    const calls = watch("/items/0/resolve");
    await renderApp(`/settings/imports/${created.id}`);
    await change();
    await waitFor(() => expect(found(created.id).items[0]?.entry_id).toMatch(/^ent_/));
    expect(calls).toEqual([{ entry_id: found(created.id).items[0]?.entry_id }]);
    expect(screen.queryByText(/import the file again/)).not.toBeInTheDocument();
  });

  it("stays as it was when refused, and says why", async () => {
    const created = bare();
    server.use(
      http.post(mockUrl("/me/imports/{id}/items/{idx}/resolve"), () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Not allowed",
            status: 422,
            code: "not_allowed",
            detail: "your account may not add works",
          },
          { status: 422, headers: { "Content-Type": "application/problem+json" } },
        ),
      ),
    );
    await renderApp(`/settings/imports/${created.id}`);
    const dialog = await change();
    expect(await within(dialog).findByText("your account may not add works")).toBeInTheDocument();
    expect(found(created.id).items[0]).toMatchObject({ work_id: "0f3c5d2e-7a10-4b6c-9d1e-100000000999" });
    expect(found(created.id).items[0]?.result).toBeUndefined();
  });
});
