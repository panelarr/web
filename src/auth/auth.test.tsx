// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { apiBaseUrl } from "@/api/client";
import { invite } from "@/mocks/data";
import { db, MOCK_SETUP_CODE, resetDb } from "@/mocks/db";
import { authMethods } from "@/mocks/oidc";
import { problem } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

describe("asking who the user is", () => {
  function countMe() {
    const seen: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (new URL(request.url).pathname.endsWith("/api/v1/me")) seen.push(request.method);
    });
    return seen;
  }

  it("doesn't, for a visitor without a session (no failed requests)", async () => {
    resetDb("signed-out");
    const seen = countMe();
    await renderApp("/downloads");
    expect(await screen.findByRole("heading", { name: "Sign in to Panelarr" })).toBeInTheDocument();
    expect(seen).toEqual([]);
  });

  it("doesn't, on a new install", async () => {
    resetDb("fresh");
    const seen = countMe();
    await renderApp("/");
    expect(await screen.findByRole("heading", { name: "Create the admin account" })).toBeInTheDocument();
    expect(seen).toEqual([]);
  });
});

describe("the sign-in page with a session hint", () => {
  const hint = () => document.cookie.includes("panelarr_csrf=");

  it.each([
    { what: "the session is over", status: 401, code: "unauthenticated", kept: false },
    { what: "the server failed", status: 500, code: "internal", kept: true },
    { what: "a proxy is down", status: 502, code: "bad_gateway", kept: true },
  ])("keeps the hint unless $what says the session is gone", async ({ status, code, kept }) => {
    resetDb("ready");
    expect(hint()).toBe(true);
    server.use(http.get(`${apiBaseUrl()}/me`, () => problem(status, code, "No")));
    await renderApp("/login");
    expect(await screen.findByRole("heading", { name: "Sign in to Panelarr" })).toBeInTheDocument();
    expect(hint()).toBe(kept);
  });
});

describe("signing in", () => {
  it("sends visitors to sign in and back where they were going", async () => {
    resetDb("signed-out");
    const { router } = await renderApp("/downloads");
    expect(await screen.findByRole("heading", { name: "Sign in to Panelarr" })).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ redirect: "/downloads" });

    await userEvent.type(screen.getByLabelText("Username"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "password123");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { name: /^Downloads$/ })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/downloads");
  });

  it("says when the password is wrong, then when there were too many tries", async () => {
    resetDb("signed-out");
    await renderApp("/login");
    const username = await screen.findByLabelText("Username");
    await userEvent.type(username, "admin");
    await userEvent.type(screen.getByLabelText("Password"), "nope-nope");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Wrong username or password.")).toBeInTheDocument();

    db().failedLogins = 5;
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/Too many attempts. Try again in 30 seconds/)).toBeInTheDocument();
  });

  it("goes to sign-in, saying why, when the session ends mid-use", async () => {
    const { router } = await renderApp("/settings?tab=profile");
    await screen.findByRole("heading", { name: "Settings" });
    db().currentUserId = undefined; // the server ended the session
    await userEvent.click(screen.getByRole("tab", { name: "Security" }));
    expect(await screen.findByText("Your session ended. Sign in again to continue.")).toBeInTheDocument();
    expect(router.state.location.search).toMatchObject({ expired: true });
  });

  it("signs out", async () => {
    const { router } = await renderApp("/more");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(db().currentUserId).toBeUndefined();
  });

  it("hides admin pages from users", async () => {
    resetDb("user");
    await renderApp("/more");
    const main = await screen.findByRole("main");
    expect(within(main).getByRole("link", { name: "Settings" })).toBeInTheDocument();
    expect(within(main).queryByRole("link", { name: "Admin" })).not.toBeInTheDocument();
  });
});

describe("the first-run wizard", () => {
  it("takes a new install from the admin account to the library", async () => {
    resetDb("fresh");
    const { router } = await renderApp("/");
    expect(await screen.findByRole("heading", { name: "Create the admin account" })).toBeInTheDocument();

    expect(screen.getByLabelText("Setup code")).toHaveFocus();
    await userEvent.type(screen.getByLabelText("Setup code"), "acde fghj-kmnp qrtv");
    await userEvent.type(screen.getByLabelText("Username"), "owner");
    await userEvent.type(screen.getByLabelText("Password"), "a-good-password");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "a-good-password");
    await userEvent.click(screen.getByRole("button", { name: "Create and continue" }));

    // Metadata service: a wrong key is explained, a right one connects.
    expect(await screen.findByRole("heading", { name: "Connect the metadata service" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Metadata service URL"), "http://meta:8901");
    await userEvent.type(screen.getByLabelText("Admin API key"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("The API key was rejected.")).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText("Admin API key"));
    await userEvent.type(screen.getByLabelText("Admin API key"), "meta-admin-key");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText(/No metadata provider has entries yet/)).toBeInTheDocument();

    // No entries yet: start the provider's first sync, then check again.
    await userEvent.click(screen.getByRole("button", { name: "Start sync" }));
    await userEvent.click(await screen.findByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByText(/No metadata provider has entries yet/)).not.toBeInTheDocument());
    await userEvent.click(await screen.findByRole("button", { name: "Continue" }));

    // Source plugins are optional.
    expect(await screen.findByRole("heading", { name: "Add a source plugin" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Plugin URL"), "http://example-plugin:8904");
    await userEvent.click(screen.getByRole("button", { name: "Add plugin" }));
    expect(await screen.findByText("Example Source Plugin")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    await userEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    expect(await screen.findByRole("heading", { name: "Library" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(db().setupCompletedAt).toBeDefined();
  });

  async function createAdmin(code?: string) {
    if (code !== undefined) {
      await userEvent.clear(screen.getByLabelText("Setup code"));
      await userEvent.type(screen.getByLabelText("Setup code"), code);
    }
    await userEvent.click(screen.getByRole("button", { name: "Create and continue" }));
  }

  async function fillAccount() {
    await userEvent.type(await screen.findByLabelText("Username"), "owner");
    await userEvent.type(screen.getByLabelText("Password"), "a-good-password");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "a-good-password");
  }

  it("shows a wrong setup code at its field", async () => {
    resetDb("fresh");
    await renderApp("/setup");
    await fillAccount();
    await createAdmin("wrong-code");

    const field = screen.getByLabelText("Setup code");
    await waitFor(() => expect(field).toBeInvalid());
    expect(field).toHaveAccessibleDescription(/That isn't the setup code/);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(field).toHaveFocus();
    expect(db().users).toHaveLength(0);

    await createAdmin(MOCK_SETUP_CODE);
    expect(await screen.findByRole("heading", { name: "Connect the metadata service" })).toBeInTheDocument();
  });

  it("says how long to wait after too many wrong codes", async () => {
    resetDb("fresh");
    db().wrongSetupCodes = 10;
    await renderApp("/setup");
    await fillAccount();
    await createAdmin("wrong-code");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many wrong codes. Try again in 60 seconds.");
  });

  it("asks for no code when the server doesn't", async () => {
    resetDb("fresh");
    db().setupCode = undefined;
    await renderApp("/setup");
    await fillAccount();
    expect(screen.queryByLabelText("Setup code")).not.toBeInTheDocument();
    await createAdmin();
    expect(await screen.findByRole("heading", { name: "Connect the metadata service" })).toBeInTheDocument();
  });

  it("works with a server from before setup codes", async () => {
    resetDb("fresh");
    db().setupCode = undefined;
    // Its status lacks the field, which today's schema requires: typed loosely on purpose.
    const older: Record<string, unknown> = {
      admin_created: false,
      meta_configured: false,
      meta_ready: false,
      completed: false,
    };
    server.use(http.get(`${apiBaseUrl()}/setup`, () => new HttpResponse(JSON.stringify(older)), { once: true }));
    await renderApp("/setup");
    await fillAccount();
    expect(screen.queryByLabelText("Setup code")).not.toBeInTheDocument();
    await createAdmin();
    expect(await screen.findByRole("heading", { name: "Connect the metadata service" })).toBeInTheDocument();
  });

  it("asks for the code once the server says it wants one", async () => {
    resetDb("fresh");
    server.use(
      http.get(`${apiBaseUrl()}/setup`, () =>
        HttpResponse.json({
          admin_created: false,
          setup_code_required: false,
          meta_configured: false,
          meta_ready: false,
          completed: false,
        }),
      ),
    );
    await renderApp("/setup");
    await fillAccount();
    await createAdmin();
    expect(await screen.findByLabelText("Setup code")).toHaveAccessibleDescription(/That isn't the setup code/);
  });

  it("can't be reopened once finished", async () => {
    const { router } = await renderApp("/setup");
    await screen.findByRole("heading", { name: "Library" });
    expect(router.state.location.pathname).toBe("/");
  });

  it("asks a signed-out admin to sign in before carrying on", async () => {
    resetDb("signed-out");
    db().setupCompletedAt = undefined;
    const { router } = await renderApp("/setup");
    await screen.findByRole("heading", { name: "Sign in to Panelarr" });
    expect(router.state.location.search).toEqual({ redirect: "/setup" });
  });
});

describe("invites", () => {
  it("create an account and sign it in", async () => {
    resetDb("signed-out");
    db().invites.push({ ...invite, token: "invite-token" });
    window.location.hash = "#token=invite-token";
    const { router } = await renderApp("/invite");
    expect(await screen.findByRole("heading", { name: "Join Panelarr" })).toBeInTheDocument();

    await userEvent.type(await screen.findByLabelText("Username"), "admin");
    await userEvent.type(screen.getByLabelText("Password"), "a-good-password");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "a-good-password");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    // The server's per-field error lands on the field.
    expect(await screen.findByText("is taken")).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText("Username"));
    await userEvent.type(screen.getByLabelText("Username"), "newcomer");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Library" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(window.location.hash).toBe("");
  });

  it("explain an invalid invite", async () => {
    resetDb("signed-out");
    window.location.hash = "#token=used-up";
    await renderApp("/invite");
    expect(await screen.findByRole("heading", { name: "This invite doesn't work" })).toBeInTheDocument();
  });

  function inviteFor(role: "user" | "admin") {
    db().invites.push({ ...invite, role, token: "invite-token" });
    window.location.hash = "#token=invite-token";
  }

  it("offers a user's invite only single sign-on while passwords are for admins", async () => {
    resetDb("sso-admins");
    inviteFor("user");
    await renderApp("/invite");
    expect(await screen.findByRole("link", { name: "Accept with SSO" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create account" })).not.toBeInTheDocument();
  });

  it("keeps the form for an admin's invite while passwords are for admins", async () => {
    resetDb("sso-admins");
    inviteFor("admin");
    await renderApp("/invite");
    expect(await screen.findByRole("link", { name: "Accept with SSO" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create account" })).toBeInTheDocument();
  });

  it("keeps the form for a user's invite while passwords are for everybody", async () => {
    resetDb("sso");
    inviteFor("user");
    await renderApp("/invite");
    expect(await screen.findByRole("link", { name: "Accept with SSO" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create account" })).toBeInTheDocument();
  });

  it("holds the form until it knows how people sign in", async () => {
    resetDb("sso-admins");
    inviteFor("user");
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    // The invite check has been answered once the mock server has finished it.
    const checked = new Promise<void>((resolve) => {
      server.events.on("request:end", ({ request }) => {
        if (new URL(request.url).pathname.endsWith("/auth/invites/check")) resolve();
      });
    });
    server.use(
      http.get(`${apiBaseUrl()}/auth/methods`, async () => {
        await held;
        return HttpResponse.json(authMethods(db()));
      }),
    );
    try {
      await renderApp("/invite");
      expect(await screen.findByText("Checking your invite…")).toBeInTheDocument();
      await checked;
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
      answer();
      expect(await screen.findByRole("link", { name: "Accept with SSO" })).toBeInTheDocument();
      expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
    } finally {
      answer();
    }
  });
});
