// SPDX-License-Identifier: GPL-3.0-or-later

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { components } from "@/api/schema.gen";
import { db } from "@/mocks/db";
import { renderApp } from "@/test/render";

/** Opens the decision model's settings, with these saved. */
async function openSettings(saved: Partial<components["schemas"]["DuplicateJudge"]> = {}) {
  await renderApp("/admin/metadata?tab=duplicates");
  Object.assign(db().judge, saved);
  const button = await screen.findByRole("button", { name: "Settings" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  return within(await screen.findByRole("dialog", { name: "Decision model" }));
}

const provider = (dialog: Awaited<ReturnType<typeof openSettings>>) =>
  dialog.getByRole("combobox", { name: "Provider" });
const covers = /Send cover images too/;

describe("the decision model's providers", () => {
  it.each([
    ["openai", "OpenAI Decisions", /Otherwise a base URL, without \/v1/, "Empty: gpt-6-luna.", true, false],
    ["typesafe", "TypeSafe", /services that speak the same API/, "Empty: jev-latest.", false, false],
    ["clef", "Cloudflare Workers AI (Clef)", /The model's run URL/, "Empty: clef.", true, true],
  ])("%s says what it needs", async (kind, name, urlHint, modelHint, hasCovers, needsUrl) => {
    const dialog = await openSettings({ url: "" });
    await userEvent.selectOptions(provider(dialog), name);
    expect(provider(dialog)).toHaveValue(kind);
    expect(dialog.getByLabelText("URL")).toHaveAccessibleDescription(urlHint);
    expect(dialog.getByLabelText("Model")).toHaveAccessibleDescription(modelHint);
    expect(dialog.queryByRole("switch", { name: covers }) !== null).toBe(hasCovers);
    expect((dialog.getByLabelText("URL") as HTMLInputElement).required).toBe(needsUrl);
  });

  it("sends no covers to TypeSafe, even if they were on", async () => {
    const dialog = await openSettings({ kind: "openai", covers: true });
    expect(dialog.getByRole("switch", { name: covers })).toBeChecked();
    await userEvent.selectOptions(provider(dialog), "typesafe");
    expect(dialog.queryByRole("switch", { name: covers })).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(db().judge).toMatchObject({ kind: "typesafe", covers: false }));
  });

  it("keeps a stored provider it doesn't know", async () => {
    const dialog = await openSettings({ kind: "something-new", covers: true });
    expect(provider(dialog)).toHaveValue("something-new");
    expect(dialog.queryByRole("switch", { name: covers })).not.toBeInTheDocument();
    await userEvent.selectOptions(provider(dialog), "typesafe");
    await userEvent.selectOptions(provider(dialog), "something-new");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(db().judge).toMatchObject({ origin: "admin", kind: "something-new", covers: true }));
  });

  it("says a saved key is kept only for the same provider and URL", async () => {
    const dialog = await openSettings({ kind: "openai", has_api_key: true });
    const key = dialog.getByLabelText("API key");
    expect(key).toHaveAccessibleDescription("A key is saved: leave empty to keep it.");
    await userEvent.selectOptions(provider(dialog), "typesafe");
    expect(key).toHaveAccessibleDescription("Stored encrypted; never shown again.");
  });
});
