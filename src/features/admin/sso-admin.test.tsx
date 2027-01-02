// SPDX-License-Identifier: GPL-3.0-or-later

import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { apiBaseUrl } from "@/api/client";
import { authMethodsQuery } from "@/auth/sso";
import { db, resetDb } from "@/mocks/db";
import { authMethods, ssoUser, systemAuth } from "@/mocks/oidc";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const reader = () => db().users.find((u) => u.username === "reader");
const linkedCard = () =>
  screen.getByRole("heading", { name: "Linked logins" }).closest("[data-slot=card]") as HTMLElement;

describe("single sign-on in the admin area", () => {
  it("adds nothing when it's off", async () => {
    await renderApp("/admin/users");
    await screen.findByText("reader");
    expect(screen.queryByText("SSO")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Invite" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.selectOptions(within(dialog).getByLabelText("Role"), "admin");
    expect(within(dialog).queryByText(/identity provider/)).not.toBeInTheDocument();
  });

  it("adds nothing to a user's page or Health when it's off", async () => {
    await renderApp(`/admin/users/${reader()?.id}`);
    await screen.findByRole("heading", { name: "Permissions" });
    expect(screen.queryByRole("heading", { name: "Linked logins" })).not.toBeInTheDocument();

    await renderApp("/admin/health");
    await screen.findByRole("heading", { name: "Server" });
    expect(screen.queryByRole("heading", { name: /Single sign-on/ })).not.toBeInTheDocument();
  });

  it("marks linked users", async () => {
    resetDb("sso");
    await renderApp("/admin/users");
    const list = (await screen.findByText("reader")).closest("ul") as HTMLElement;
    const row = (name: string) => within(list).getByText(name).closest("li") as HTMLElement;
    await waitFor(() => expect(within(row("reader")).getByText("SSO")).toBeInTheDocument());
    expect(within(row("Casey")).getByText("SSO")).toBeInTheDocument();
    expect(within(row("admin")).queryByText("SSO")).not.toBeInTheDocument();
  });

  it("lists a user's logins and unlinks one", async () => {
    resetDb("sso");
    await renderApp(`/admin/users/${reader()?.id}`);
    const rows = await within(await waitFor(linkedCard)).findByRole("list", { name: "Linked logins" });
    expect(within(rows).getByText(/reader@example\.com/)).toBeInTheDocument();
    await userEvent.click(within(rows).getByRole("button", { name: "Unlink" }));
    expect(await within(linkedCard()).findByText(/No login is linked/)).toBeInTheDocument();
    expect(db().identities.some((i) => i.user_id === reader()?.id)).toBe(false);
  });

  it("explains why a user's only way in can't be unlinked, and offers a first password", async () => {
    resetDb("sso");
    await renderApp(`/admin/users/${ssoUser.id}`);
    expect(await screen.findByRole("heading", { name: "Set a password" })).toBeInTheDocument();
    const rows = await within(await waitFor(linkedCard)).findByRole("list", { name: "Linked logins" });
    await userEvent.click(within(rows).getByRole("button", { name: "Unlink" }));
    expect(
      await screen.findByText("This is their only way to sign in. Set a password for them first, or disable the user."),
    ).toBeInTheDocument();
  });

  it("shows how single sign-on is configured on Health", async () => {
    resetDb("sso");
    await renderApp("/admin/health");
    const heading = await screen.findByRole("heading", { name: /Single sign-on/ });
    const card = heading.closest("[data-slot=card]") as HTMLElement;
    const settings = card.querySelector("dl") as HTMLElement;
    expect(within(settings).getByText("https://id.example.com")).toBeInTheDocument();
    expect(within(settings).getByText("panelarr-admins")).toBeInTheDocument();
    expect(within(settings).getByText("Here and at the provider")).toBeInTheDocument();
    expect(within(card).getByText("Healthy")).toBeInTheDocument();
  });

  const noPassword = "Password sign-in is for admins, so this person can't sign in with a password now.";
  const noWayIn =
    "Password sign-in is for admins, so this person can't sign in after this. They need to link a login first.";
  const adminsOnly = () => {
    resetDb("sso");
    const oidc = db().oidc;
    if (oidc) oidc.password = "admins";
  };
  /** The notes need the answer about sign-in: only once it's there does their absence say something. */
  const signInKnown = (queryClient: QueryClient) => act(() => queryClient.ensureQueryData(authMethodsQuery()));

  it("says by a new user's password that it won't sign a non-admin in", async () => {
    adminsOnly();
    await renderApp("/admin/users");
    await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(noPassword)).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText("Role"), "admin");
    expect(within(dialog).queryByText(noPassword)).not.toBeInTheDocument();
  });

  it("says nothing by a new user's password until the sign-in methods have answered", async () => {
    adminsOnly();
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get(mockUrl("/auth/methods"), async () => {
        await answered;
        return HttpResponse.json(authMethods(db()));
      }),
    );
    await renderApp("/admin/users");
    await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog");
    // Asked but not answered: the note waits, so its absence says nothing yet.
    expect(within(dialog).queryByText(noPassword)).not.toBeInTheDocument();
    answer();
    expect(await within(dialog).findByText(noPassword)).toBeInTheDocument();
  });

  it("says by a password reset and a demotion that a user without a linked login is shut out", async () => {
    adminsOnly();
    db().identities = [];
    const user = reader();
    if (user) user.role = "admin";
    const { queryClient } = await renderApp(`/admin/users/${user?.id}`);
    const role = await screen.findByLabelText("Role");
    await signInKnown(queryClient);
    expect(screen.queryByText(noPassword)).not.toBeInTheDocument();
    expect(screen.queryByText(noWayIn)).not.toBeInTheDocument();

    await userEvent.selectOptions(role, "user");
    expect(await screen.findByText(noWayIn)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    // Saved: a user now, so the password card says it too.
    expect(await screen.findByText(noPassword)).toBeInTheDocument();
    expect(screen.queryByText(noWayIn)).not.toBeInTheDocument();
  });

  it("says nothing by an admin's password, since an admin can still sign in with one", async () => {
    adminsOnly();
    db().identities = [];
    const user = reader();
    if (user) user.role = "admin";
    const { queryClient } = await renderApp(`/admin/users/${user?.id}`);
    await screen.findByRole("heading", { name: "Permissions" });
    await signInKnown(queryClient);
    expect(screen.queryByText(noPassword)).not.toBeInTheDocument();
  });

  it("says neither for somebody with a linked login", async () => {
    adminsOnly();
    const user = reader();
    if (user) user.role = "admin";
    const { queryClient } = await renderApp(`/admin/users/${user?.id}`);
    await userEvent.selectOptions(await screen.findByLabelText("Role"), "user");
    await signInKnown(queryClient);
    expect(screen.queryByText(noWayIn)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(reader()?.role).toBe("user"));
    await screen.findByText("Account saved.");
    expect(screen.queryByText(noPassword)).not.toBeInTheDocument();
  });

  it("doesn't wait for the identity provider before it says so", async () => {
    adminsOnly();
    let answer!: () => void;
    const silent = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get(`${apiBaseUrl()}/system/auth`, async () => {
        await silent;
        return HttpResponse.json(systemAuth(db()));
      }),
    );
    try {
      await renderApp("/admin/users");
      await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText(noPassword)).toBeInTheDocument();
    } finally {
      answer();
    }
  });

  it.each(["sso", "ready"] as const)("says nothing with passwords for everybody (%s)", async (scenario) => {
    resetDb(scenario);
    db().identities = [];
    const user = reader();
    const { queryClient, router } = await renderApp("/admin/users");
    await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
    await screen.findByRole("dialog");
    await signInKnown(queryClient);
    expect(screen.queryByText(noPassword)).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    if (user) user.role = "admin";
    await act(() => router.navigate({ to: "/admin/users/$userId", params: { userId: user?.id ?? "" } }));
    await userEvent.selectOptions(await screen.findByLabelText("Role"), "user");
    expect(screen.queryByText(noWayIn)).not.toBeInTheDocument();
    expect(screen.queryByText(noPassword)).not.toBeInTheDocument();
  });

  it("warns that an admin invite follows the provider's admin groups", async () => {
    resetDb("sso");
    await renderApp("/admin/users");
    await userEvent.click(await screen.findByRole("button", { name: "Invite" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/identity provider manages the admin role/)).not.toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText("Role"), "admin");
    expect(await within(dialog).findByText("The identity provider manages the admin role")).toBeInTheDocument();
    expect(within(dialog).getByText(/members of panelarr-admins admins.*they become a user/)).toBeInTheDocument();
  });
});
