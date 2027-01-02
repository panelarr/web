// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { unifiedChapters } from "@/mocks/chapters";
import { db } from "@/mocks/db";
import { addToLibrary } from "@/mocks/handlers";
import { mockUrl, problem } from "@/mocks/op";
import { tickMatching } from "@/mocks/works";
import { FakeEventSource } from "@/test/fake-event-source";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const ENDED = "Your session ended. Sign in again to continue.";

const streams = () => [...FakeEventSource.open];
const connected = (count = 1) =>
  waitFor(() => {
    expect(streams()).toHaveLength(count);
    for (const stream of streams()) expect(stream.readyState).toBe(FakeEventSource.OPEN);
  });

/** What the server does to a stream whose session is over: ends it, then refuses the next one. */
async function refuse() {
  await act(async () => {
    for (const stream of streams()) stream.refuse();
  });
}

/** How often the app asked who the user is from here on, counted when answered. */
function countMe() {
  const answered: number[] = [];
  server.events.on("response:mocked", ({ request, response }) => {
    if (new URL(request.url).pathname.endsWith("/api/v1/me")) answered.push(response.status);
  });
  return answered;
}

async function signIn() {
  await userEvent.type(screen.getByLabelText("Username"), "admin");
  await userEvent.type(screen.getByLabelText("Password"), "password123");
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("a refused event stream", () => {
  it("leads to sign-in when the session is over, and back after it, with nothing touched", async () => {
    const { router } = await renderApp("/settings?tab=profile");
    await screen.findByRole("heading", { name: "Settings" });
    await connected();

    db().currentUserId = undefined;
    await refuse();
    expect(await screen.findByText(ENDED)).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ redirect: "/settings?tab=profile", expired: true });
    expect(streams()).toEqual([]);

    await signIn();
    await waitFor(() => expect(router.state.location.href).toBe("/settings?tab=profile"));
  });

  it.each([
    ["the server fails", () => problem(500, "internal", "Internal error")],
    ["a proxy has no server", () => new HttpResponse("<html>Bad gateway</html>", { status: 502 })],
    ["the server is restarting", () => problem(503, "unavailable", "Unavailable")],
    ["there are too many requests", () => problem(429, "rate_limited", "Too many requests")],
    ["there is no network", () => HttpResponse.error()],
    [
      "a proxy wants its own sign-in",
      () => new HttpResponse("<html>Sign in</html>", { status: 401, headers: { "Content-Type": "text/html" } }),
    ],
  ])("keeps the page and what was typed when %s", async (_, answer) => {
    const { router } = await renderApp("/settings?tab=profile");
    const name = await screen.findByLabelText("Display name");
    await connected();
    await userEvent.type(name, " typed");
    const typed = (name as HTMLInputElement).value;

    server.use(http.get(mockUrl("/me"), answer));
    const asked = countMe();
    let failed = 0;
    server.events.on("request:end", ({ request }) => {
      if (new URL(request.url).pathname.endsWith("/api/v1/me")) failed++;
    });
    await refuse();
    await waitFor(() => expect(failed).toBe(1), { timeout: 900 });
    // Answered before the next try at the stream, whose own reconnect reads `/me` again.
    expect(streams()).toEqual([]);

    expect(router.state.location.pathname).toBe("/settings");
    expect(name).toHaveValue(typed);
    expect(document.cookie).toContain("panelarr_csrf");
    expect(asked.length).toBeLessThanOrEqual(1);
  });

  it("doesn't end a session begun while it was asking who the user is", async () => {
    const { router } = await renderApp("/settings?tab=profile");
    await screen.findByRole("heading", { name: "Settings" });
    await connected();

    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let asked = false;
    server.use(
      http.get(
        mockUrl("/me"),
        async () => {
          asked = true;
          await held;
          return problem(401, "unauthenticated", "Unauthenticated");
        },
        { once: true },
      ),
    );
    await refuse();
    await waitFor(() => expect(asked).toBe(true));

    // Another tab signs in before the old session's answer is there.
    // biome-ignore lint/suspicious/noDocumentCookie: the server sets this cookie; the test plays the server
    document.cookie = "panelarr_csrf=token-of-a-new-session; path=/";
    const answered = countMe();
    await act(async () => answer());
    await waitFor(() => expect(answered).toContain(401));
    // Time for the handler to have left the page, were it going to.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(router.state.location.pathname).toBe("/settings");
    expect(document.cookie).toContain("panelarr_csrf=token-of-a-new-session");
  });

  it("is not the same as a dropped connection, which the browser restores by itself", async () => {
    await renderApp("/downloads");
    await connected();
    const asked = countMe();
    const [stream] = streams();
    await act(async () => stream?.drop());
    expect(streams()).toEqual([stream]);
    expect(asked).toEqual([]);
  });

  it("sends every tab to sign in", async () => {
    const first = await renderApp("/downloads");
    const second = await renderApp("/history");
    await connected(2);

    db().currentUserId = undefined;
    await refuse();
    await waitFor(() => {
      expect(first.router.state.location.search).toEqual({ redirect: "/downloads", expired: true });
      expect(second.router.state.location.search).toEqual({ redirect: "/history", expired: true });
    });
  });

  it("keeps the reader's place for after the sign-in", async () => {
    const user = db().users[0];
    if (!user) throw new Error("no user");
    for (const source of db().sources) source.health = { status: "ok" };
    addToLibrary(user, "ent_1000"); // a manga: single page, right to left
    tickMatching(db());
    db().readerSettings[user.id] = { global: { transition: "none" } };
    const work = db().works.find((w) => w.entry_id === "ent_1000");
    const chapter = unifiedChapters(db(), work?.id ?? "", user.id)[0]?.chapter.id ?? "";
    const pageText = () => screen.getByText(/^Page \d+ of \d+$/);

    const { router } = await renderApp(`/read/${chapter}`);
    await screen.findByText("The Lantern Keeper");
    await connected();

    // Over before the page turn is saved.
    db().currentUserId = undefined;
    await userEvent.keyboard("{ArrowLeft}");
    expect(pageText()).toHaveTextContent("Page 2 of");
    await refuse();
    expect(await screen.findByText(ENDED)).toBeInTheDocument();

    await signIn();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/read/${chapter}`));
    expect(await screen.findByText("The Lantern Keeper")).toBeInTheDocument();
    expect(pageText()).toHaveTextContent("Page 2 of");
    await waitFor(() => expect(db().progress[user.id]?.[chapter]?.page).toBe(1));
  });
});

describe("a stream that ends because the rights changed", () => {
  /** The server ends the stream; the browser connects again with the rights of now. */
  async function reconnect() {
    await act(async () => {
      for (const stream of streams()) {
        stream.drop();
        stream.reconnect();
      }
    });
  }

  it("takes the new role over without a reload, leaving an admin page", async () => {
    const { router } = await renderApp("/admin/users");
    const nav = (await screen.findAllByRole("navigation", { name: "Main" }))[0] as HTMLElement;
    expect(within(nav).getByRole("link", { name: "Admin" })).toBeInTheDocument();
    await connected();

    const admin = db().users.find((u) => u.id === db().currentUserId);
    if (admin) admin.role = "user";
    await reconnect();

    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.queryByRole("link", { name: "Admin" })).not.toBeInTheDocument();
  });
});
