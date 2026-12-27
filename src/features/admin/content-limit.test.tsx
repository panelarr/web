// SPDX-License-Identifier: GPL-3.0-or-later

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";
import { db, resetDb } from "@/mocks/db";
import { mockUrl, problem } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const card = async () =>
  (await screen.findByRole("heading", { name: "Content limit" })).closest("[data-slot=card]") as HTMLElement;

describe("the instance's content limit", () => {
  it("is off until an admin sets it, and can be lifted again", async () => {
    await renderApp("/admin/metadata");
    const limit = await card();
    const select = await within(limit).findByRole("combobox", { name: "Show up to" });
    expect(select).toHaveValue("");
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["No limit", "Safe", "Suggestive", "Erotic", "Pornographic"]);

    await userEvent.selectOptions(select, "erotic");
    await userEvent.click(within(limit).getByRole("checkbox", { name: "Hide works without a rating" }));
    expect(db().catalogSettings).toEqual({ hide_unrated: false });
    await userEvent.click(within(limit).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Nothing above erotic is shown now.")).toBeInTheDocument();
    expect(db().catalogSettings).toEqual({ max_content_rating: "erotic", hide_unrated: true });

    const again = await card();
    await userEvent.selectOptions(await within(again).findByRole("combobox", { name: "Show up to" }), "");
    await userEvent.click(within(again).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(db().catalogSettings).toEqual({ hide_unrated: true }));
  });

  it("says when it wasn't saved", async () => {
    server.use(http.put(mockUrl("/system/catalog/settings"), () => problem(503, "meta_unavailable", "Unavailable")));
    await renderApp("/admin/metadata");
    const limit = await card();
    await userEvent.click(await within(limit).findByRole("button", { name: "Save" }));
    expect(await within(limit).findByText("Not saved")).toBeInTheDocument();
  });

  it("is said in a user's editor when it is below their own ceiling", async () => {
    resetDb("ready");
    db().catalogSettings = { max_content_rating: "safe", hide_unrated: false };
    const reader = db().users.find((u) => u.username === "reader");
    await renderApp(`/admin/users/${reader?.id}`);
    expect(await screen.findByText(/the catalogue shows nothing above safe, whatever is chosen/)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Content up to"), "safe");
    expect(screen.queryByText(/whatever is chosen/)).not.toBeInTheDocument();
  });
});
