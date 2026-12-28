// SPDX-License-Identifier: GPL-3.0-or-later

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import { CATALOG } from "@/mocks/catalog";
import { db, resetDb } from "@/mocks/db";
import { emit } from "@/mocks/events";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { seriesKey } from "@/mocks/sources";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const ORCHARD = "Lanterns of the Quiet Orchard";

/** Every request to a source (a search or a series read) the app makes. */
function watchSources() {
  const asked: string[] = [];
  const listener = ({ request }: { request: Request }) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const source = /\/search\/sources\/([^/]+)/.exec(path)?.[1];
    if (source) asked.push(source);
  };
  server.events.on("request:start", listener);
  return asked;
}

afterEach(() => server.events.removeAllListeners("request:start"));

const section = (name: string) => screen.findByRole("region", { name: new RegExp(`^${name}`) });

async function search(text: string) {
  const box = await screen.findByRole("searchbox", { name: "Search your sources" });
  await userEvent.clear(box);
  await userEvent.type(box, `${text}{Enter}`);
}

/** Searchable sources besides the mock's own, up to the five one search may ask. */
function moreSources(count: number) {
  const first = db().sources[0];
  if (!first) throw new Error("no source");
  for (let i = 1; i <= count; i++) db().sources.push({ ...first, id: `example:200${i}`, name: `Extra ${i}` });
}

describe("searching the sources", () => {
  it("has no tab, and no page, for somebody who may not add series", async () => {
    resetDb("user");
    const reader = db().users.find((u) => u.username === "reader");
    if (reader) reader.grants.may_add = false;
    let listed = 0;
    server.use(
      http.get(mockUrl("/search/sources"), () => {
        listed++;
        return HttpResponse.json({ sources: [] });
      }),
    );
    const { router } = await renderApp("/browse/sources");
    await waitFor(() => expect(router.state.location.pathname).toBe("/browse"));
    await screen.findByRole("heading", { name: "Browse" });
    expect(screen.queryByRole("link", { name: "Sources" })).not.toBeInTheDocument();
    expect(listed).toBe(0);
  });

  it("has no tab without a source that can search, and says what to do", async () => {
    for (const source of db().sources) source.capabilities = [];
    await renderApp("/browse/sources");
    expect(await screen.findByRole("heading", { name: "No source to search" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Catalogue" })).not.toBeInTheDocument();
  });

  it("asks only when told to, and lets each source answer for itself", async () => {
    const asked = watchSources();
    await renderApp("/browse");
    await userEvent.click(await screen.findByRole("link", { name: "Sources" }));
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search your sources" }), "orchard");
    await delay(500);
    expect(asked).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Search" }));

    const good = await section("Example Source");
    expect(await within(good).findByRole("link", { name: new RegExp(ORCHARD) })).toBeInTheDocument();
    const failing = await section("Sample Scans");
    expect(await within(failing).findByText("Sample Scans didn't answer")).toBeInTheDocument();
    expect(within(failing).getByRole("button", { name: "Try Sample Scans again" })).toBeEnabled();
    expect(asked.sort()).toEqual(["example:1001", "example:1002"]);

    // The same search, submitted again, asks again.
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(asked).toHaveLength(4));
  });

  it("asks three sources at a time at most, and stops when the page is left", async () => {
    moreSources(4);
    let running = 0;
    let most = 0;
    let stopped = 0;
    server.use(
      http.post(mockUrl("/search/sources/{source_id}"), async ({ request }) => {
        running++;
        most = Math.max(most, running);
        request.signal.addEventListener("abort", () => stopped++);
        await delay(150);
        running--;
        return HttpResponse.json({ series: [], has_next_page: false });
      }),
    );
    const asked = watchSources();
    const ids = ["example:1001", "example:2001", "example:2002", "example:2003", "example:2004"];
    const { router } = await renderApp(`/browse/sources?q=a&s=${encodeURIComponent(JSON.stringify(ids))}`);
    await waitFor(() => expect(screen.getAllByText(/Nothing found on/)).toHaveLength(5));
    expect(most).toBe(3);

    asked.length = 0;
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(asked).toHaveLength(3));
    await router.navigate({ to: "/browse" });
    await delay(400);
    // The three in flight were stopped; the two waiting never left.
    expect(stopped).toBe(3);
    expect(asked).toHaveLength(3);
  });

  it.each(["source_busy", "rate_limited"])("counts down when a source answers %s", async (code) => {
    server.use(
      http.post(mockUrl("/search/sources/{source_id}"), () =>
        HttpResponse.json(
          { type: "about:blank", title: "Too many requests", status: 429, code },
          { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "30" } },
        ),
      ),
    );
    await renderApp("/browse/sources");
    await search("orchard");
    const good = await section("Example Source");
    expect(await within(good).findByText("Example Source is busy")).toBeInTheDocument();
    const again = within(good).getByRole("button", { name: "Try Example Source again" });
    expect(again).toBeDisabled();
    expect(again).toHaveTextContent(/^Try again in (30|29) s$/);

    // A screen reader reads an alert out when it changes: the counting is not part of it.
    const alert = within(good).getByRole("alert");
    expect(alert).toHaveTextContent("Example Source is busy");
    expect(alert).not.toContainElement(again);
    const changed: MutationRecord[] = [];
    const watch = new MutationObserver((records) => changed.push(...records));
    watch.observe(alert, { subtree: true, childList: true, characterData: true, attributes: true });
    const before = again.textContent;
    await waitFor(() => expect(again.textContent).not.toBe(before), { timeout: 3000 });
    watch.disconnect();
    expect(changed).toEqual([]);
    expect(again).toHaveAccessibleName("Try Example Source again");
  });

  it("keeps the focus on the source's section when it is tried again", async () => {
    await renderApp("/browse/sources");
    await search("orchard");
    const failing = await section("Sample Scans");
    await userEvent.click(await within(failing).findByRole("button", { name: "Try Sample Scans again" }));
    expect(within(failing).getByRole("heading", { name: /Sample Scans/ })).toHaveFocus();
  });

  it("stops at an empty page, whatever the source claims", async () => {
    server.use(
      http.post(mockUrl("/search/sources/{source_id}"), async ({ request }) => {
        const { page } = (await request.json()) as { page: number };
        return HttpResponse.json({
          series:
            page === 1 ? [{ key: "/a", title: "A Title", alt_titles: [], authors: [], artists: [], genres: [] }] : [],
          has_next_page: true,
        });
      }),
    );
    const asked = watchSources();
    await renderApp(`/browse/sources?q=a&s=${encodeURIComponent('["example:1001"]')}`);
    await userEvent.click(await screen.findByRole("button", { name: "More from Example Source" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "More from Example Source" })).not.toBeInTheDocument(),
    );
    expect(asked).toHaveLength(2);
  });

  it("remembers the chosen sources on the device", async () => {
    await renderApp("/browse/sources");
    await userEvent.click(await screen.findByRole("button", { name: "Choose sources" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose sources" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Sample Scans/ }));
    expect(JSON.parse(localStorage.getItem("panelarr-search-sources") ?? "")).toEqual(["example:1001"]);
  });
});

describe("adding what a source has", () => {
  const preview = (key: string) =>
    `/browse/sources/preview?source=${encodeURIComponent("example:1001")}&key=${encodeURIComponent(key)}`;

  it("adds without metadata, and the series page asks the catalogue nothing", async () => {
    let catalogue = 0;
    server.use(
      http.get(mockUrl("/catalog/entries/{entry_id}"), () => {
        catalogue++;
        return problem(404, "not_found", "Not found");
      }),
    );
    const { router } = await renderApp(preview(seriesKey(900)));
    expect(await screen.findByRole("heading", { name: ORCHARD })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add to library" }));
    const dialog = await screen.findByRole("dialog", { name: "Which work is it?" });
    await userEvent.click(within(dialog).getByRole("button", { name: /add without metadata/i }));

    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/works\//));
    expect(await screen.findByText("No metadata")).toBeInTheDocument();
    expect(screen.getByText("Mira Holloway")).toBeInTheDocument();
    const description = screen.getByRole("region", { name: "Description" });
    expect(within(description).getByText(/only burns at dusk/)).toBeInTheDocument();
    expect(within(description).getByText("Mystery")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Details" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Series menu" }));
    expect(await screen.findByRole("menuitem", { name: "Sources" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Details" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    // Removed and added again by its own ID.
    await userEvent.click(screen.getByRole("button", { name: "In library" }));
    await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "In library" })).toBeInTheDocument());
    await router.navigate({ to: "/" });
    expect(await screen.findByRole("link", { name: new RegExp(`${ORCHARD}.*No metadata`) })).toBeInTheDocument();
    expect(catalogue).toBe(0);
  });

  it("follows a series page that gets its catalogue entry while it is open", async () => {
    const { router } = await renderApp(preview(seriesKey(900)));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    await userEvent.click(await screen.findByRole("button", { name: /add without metadata/i }));
    await screen.findByText("No metadata");
    const work = db().works[0];
    const entry = CATALOG[0];
    if (!work || !entry) throw new Error("nothing to match");
    delete work.unmatched;
    work.entry_id = entry.id;
    emit("work.updated", { work_id: work.id });
    await waitFor(() => expect(screen.queryByText("No metadata")).not.toBeInTheDocument());
    expect(screen.getByRole("link", { name: "Details" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/works/${work.id}`);
  });

  it("says when the catalogue couldn't be asked, and still adds", async () => {
    server.use(
      http.post(mockUrl("/library/from-source"), async ({ request }) => {
        const body = (await request.clone().json()) as { without_entry?: boolean };
        if (!body.without_entry) {
          return problem(503, "meta_unavailable", "Unavailable", "Can't reach the metadata service.");
        }
        return undefined;
      }),
    );
    const { router } = await renderApp(preview(seriesKey(900)));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    const dialog = await screen.findByRole("dialog", { name: "The catalogue couldn't be asked" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Add without metadata" }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/works\//));
  });

  it("shows the server's reason when it refuses", async () => {
    server.use(
      http.post(mockUrl("/library/from-source"), () =>
        problem(403, "series_refused", "Forbidden", "you can't add this series without metadata"),
      ),
    );
    await renderApp(preview(seriesKey(900)));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("you can't add this series without metadata")).toBeInTheDocument();
  });

  it("marks a series that is here already, and adds it by its work", async () => {
    const admin = db().users[0];
    if (!admin) throw new Error("no user");
    addToLibrary(admin, "ent_1000", { source_id: "example:1001", key: seriesKey(0) });
    db().library = [];
    await renderApp(preview(seriesKey(0)));
    expect(await screen.findByText("In Panelarr, not in your library")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("In your library")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toBeInTheDocument();
  });
  it("says so when no entry is likely, sends one request for a double click and gives focus back", async () => {
    let sent = 0;
    server.use(
      http.post(mockUrl("/library/from-source"), async ({ request }) => {
        const body = (await request.clone().json()) as { without_entry?: boolean };
        if (!body.without_entry) return HttpResponse.json({ added: false, candidates: [] });
        sent++;
        await delay(100);
        return undefined;
      }),
    );
    const { router } = await renderApp(preview(seriesKey(900)));
    const add = await screen.findByRole("button", { name: "Add to library" });
    await userEvent.click(add);
    let dialog = await screen.findByRole("dialog", { name: "Which work is it?" });
    expect(dialog).toHaveAccessibleDescription(/^No likely entry in the catalogue/);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(add).toHaveFocus());

    await userEvent.click(add);
    dialog = await screen.findByRole("dialog", { name: "Which work is it?" });
    await userEvent.dblClick(within(dialog).getByRole("button", { name: "Add without metadata" }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/works\//));
    expect(sent).toBe(1);
  });

  it("doesn't claim nothing was added when the answer is lost", async () => {
    server.use(http.post(mockUrl("/library/from-source"), () => HttpResponse.error()));
    await renderApp(preview(seriesKey(900)));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("Couldn't tell whether it was added")).toBeInTheDocument();
  });

  it("says nothing was added when the source itself failed", async () => {
    server.use(
      http.post(mockUrl("/library/from-source"), () =>
        problem(502, "source_failed", "The source failed", "The source didn't answer."),
      ),
    );
    await renderApp(preview(seriesKey(900)));
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("Not added")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't tell whether it was added")).not.toBeInTheDocument();
  });
});

describe("an add that answers late", () => {
  const preview = (key: string) =>
    `/browse/sources/preview?source=${encodeURIComponent("example:1001")}&key=${encodeURIComponent(key)}`;

  /** Holds the answer to "without metadata" until released; other adds ask which work it is. */
  function hold(answer?: () => Response) {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(mockUrl("/library/from-source"), async ({ request }) => {
        const body = (await request.clone().json()) as { without_entry?: boolean };
        if (!body.without_entry) return HttpResponse.json({ added: false, candidates: [] });
        await released;
        return answer?.();
      }),
    );
    return () => release();
  }

  async function addWithoutMetadata() {
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add without metadata" }));
  }

  const said = () => screen.findByText(`Added ${ORCHARD} without metadata.`);

  it("stays put when the dialog was closed, and still says and shows it", async () => {
    const release = hold();
    const { router } = await renderApp(preview(seriesKey(900)));
    await addWithoutMetadata();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    release();
    expect(await said()).toBeInTheDocument();
    expect(await screen.findByText("In your library")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/browse/sources/preview");
  });

  it("stays away when the page was left", async () => {
    const release = hold();
    const { router } = await renderApp(preview(seriesKey(900)));
    await addWithoutMetadata();
    await router.navigate({ to: "/browse" });
    release();
    expect(await said()).toBeInTheDocument();
    await delay(100);
    expect(router.state.location.pathname).toBe("/browse");
  });

  it.each([
    ["the dialog was closed", async () => userEvent.keyboard("{Escape}")],
    [
      "the page was left",
      async (router: Awaited<ReturnType<typeof renderApp>>["router"]) => router.navigate({ to: "/browse" }),
    ],
  ])("says that an add failed after %s", async (_, leave) => {
    const release = hold(() => problem(403, "series_refused", "Refused", "You can't add this series."));
    const { router } = await renderApp(preview(seriesKey(900)));
    await addWithoutMetadata();
    await leave(router);
    release();
    expect(await screen.findByText(`“${ORCHARD}” wasn't added. You can't add this series.`)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("leaves the next series' dialog open", async () => {
    const release = hold();
    const { router } = await renderApp(preview(seriesKey(900)));
    await addWithoutMetadata();
    await userEvent.keyboard("{Escape}");
    await router.navigate({ to: "/browse/sources/preview", search: { source: "example:1001", key: seriesKey(901) } });
    await userEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    await screen.findByRole("dialog", { name: "Which work is it?" });
    release();
    expect(await said()).toBeInTheDocument();
    await delay(100);
    expect(screen.getByRole("dialog", { name: "Which work is it?" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/browse/sources/preview");
  });
});
