// SPDX-License-Identifier: GPL-3.0-or-later

// Another person signs in under an open page: it is built anew, and nothing of it goes out in their
// name. The same person signing in again keeps everything.

import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { forgetPage, page } from "@/api/person";
import { createQueryClient } from "@/api/query-client";
import { AnswerStore, answersKey } from "@/features/imports/answers";
import { type adminUser, me, readerUser } from "@/mocks/data";
import { db, syncSessionCookie } from "@/mocks/db";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";
import { themeStore } from "@/theme/theme";

/** Requests that change something, as they reach the server: method, path and CSRF token. */
let sent: string[];
const note = ({ request }: { request: Request }) => {
  if (request.method === "GET") return;
  const path = new URL(request.url).pathname.replace("/api/v1", "");
  sent.push(`${request.method} ${path} ${request.headers.get("X-CSRF-Token")}`);
};

beforeEach(() => {
  sent = [];
  server.events.on("request:start", note);
  vi.spyOn(page, "reload").mockImplementation(() => {});
});
afterEach(() => server.events.removeListener("request:start", note));

function cookie(token: string) {
  // biome-ignore lint/suspicious/noDocumentCookie: the server sets this cookie; the test plays the server
  document.cookie = `panelarr_csrf=${token}; path=/`;
}
/** Signs in from another tab. */
function signIn(user: typeof adminUser | typeof readerUser) {
  db().currentUserId = user.id;
  syncSessionCookie();
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

const profile = async () => {
  const app = await renderApp("/settings?tab=profile");
  const name = await screen.findByLabelText("Display name");
  await userEvent.clear(name);
  await userEvent.type(name, "Typed by the first");
  return { ...app, name };
};
const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));

describe("another person signs in in a second tab", () => {
  it("what was typed is not saved for them: the page is built anew", async () => {
    const { name, queryClient } = await profile();
    signIn(readerUser);
    await save();
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    await settled();
    expect(sent).toEqual([]);
    // Their answer to who it is never reached this page.
    expect(queryClient.getQueryData(["get", "/me", undefined])).not.toMatchObject({ user: { id: readerUser.id } });
    expect(name).toHaveValue("Typed by the first");
  });

  // The other tab signs in while this one asks who the session is: the answer is the first person's.
  const signInWhileAsked = () =>
    server.use(
      http.get(
        mockUrl("/me"),
        () => {
          signIn(readerUser);
          return HttpResponse.json(me);
        },
        { once: true },
      ),
    );

  it("while a save asks who it is: it doesn't go out in their session", async () => {
    await profile();
    cookie("a-new-session");
    signInWhileAsked();
    await save();
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    await settled();
    expect(sent).toEqual(["PATCH /me null"]);
  });

  it("while the tab looks who it is: the session isn't taken for the first person's", async () => {
    await profile();
    cookie("a-new-session");
    signInWhileAsked();
    window.dispatchEvent(new Event("focus"));
    await settled();
    await save();
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    await settled();
    expect(sent).toEqual([]);
  });

  it("none of their data reaches the page with the next answer", async () => {
    const { queryClient } = await renderApp("/settings?tab=profile");
    await screen.findByLabelText("Display name");
    signIn(readerUser);
    const read = vi.fn();
    void queryClient
      .fetchQuery({ queryKey: ["probe"], queryFn: async () => (await api.GET("/me/sessions")).data })
      .then(read);
    await waitFor(() => expect(page.reload).toHaveBeenCalledTimes(1));
    await settled();
    expect(read).not.toHaveBeenCalled();
  });

  it("looking at the tab again is enough", async () => {
    await renderApp("/settings?tab=profile");
    await screen.findByLabelText("Display name");
    window.dispatchEvent(new Event("focus"));
    await settled();
    expect(page.reload).not.toHaveBeenCalled();
    signIn(readerUser);
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
  });

  it("an import's answers are not sent, and the reload is not held up", async () => {
    await renderApp("/settings?tab=profile");
    await screen.findByLabelText("Display name");
    const queryClient = createQueryClient();
    const store = new AnswerStore(queryClient, "0d5f6a7e-0000-4000-8000-000000000009");
    queryClient.setQueryData(answersKey("0d5f6a7e-0000-4000-8000-000000000009"), store);
    store.answer({ idx: 0, title: "A title" } as never, { entryId: "ent_1001" }, false);
    const warned = () => {
      const leaving = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(leaving);
      return leaving.defaultPrevented;
    };
    expect(warned()).toBe(true);
    signIn(readerUser);
    void store.sendPicked().catch(() => {});
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    await settled();
    expect(sent).toEqual([]);
    expect(warned()).toBe(false);
  });

  it("signing out is not done in their name either", async () => {
    await renderApp("/settings?tab=profile");
    await screen.findByLabelText("Display name");
    signIn(readerUser);
    void api.POST("/auth/logout");
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    expect(sent).toEqual([]);
    expect(db().currentUserId).toBe(readerUser.id);
  });
});

describe("the same person signs in again", () => {
  it("keeps what was typed, and saves it in the new session", async () => {
    const { name } = await profile();
    cookie("a-new-session");
    window.dispatchEvent(new Event("focus"));
    await settled();
    expect(name).toHaveValue("Typed by the first");
    cookie("a-newer-session");
    await save();
    await waitFor(() => expect(sent).toEqual(["PATCH /me a-newer-session"]));
    expect(page.reload).not.toHaveBeenCalled();
  });
});

describe("signing out and in as another person in the same tab", () => {
  const signInAs = async (username: string) => {
    await userEvent.type(await screen.findByLabelText("Username"), username);
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
  };
  const signedOut = async () => {
    const app = await renderApp("/settings?tab=profile");
    await screen.findByLabelText("Display name");
    themeStore.setState((prev) => ({ ...prev, theme: "forest" }));
    localStorage.setItem("panelarr-search-sources", "[1]");
    await api.POST("/auth/logout");
    app.queryClient.clear();
    await app.router.navigate({ to: "/login" });
    return app;
  };

  it("builds the page anew, without what this browser kept for the first", async () => {
    await signedOut();
    await signInAs("reader");
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    expect(localStorage.getItem("panelarr-search-sources")).toBeNull();
    expect(themeStore.state.theme).not.toBe("forest");
  });

  it("keeps everything for the same person", async () => {
    const { router } = await signedOut();
    await signInAs("admin");
    await waitFor(() => expect(router.state.location.pathname).not.toBe("/login"));
    await settled();
    expect(page.reload).not.toHaveBeenCalled();
    expect(localStorage.getItem("panelarr-search-sources")).toBe("[1]");
    expect(themeStore.state.theme).toBe("forest");
  });

  it("also when the page was loaded in between", async () => {
    await signedOut();
    forgetPage();
    await signInAs("reader");
    await waitFor(() => expect(page.reload).toHaveBeenCalled());
    expect(localStorage.getItem("panelarr-search-sources")).toBeNull();
  });
});
