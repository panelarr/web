// SPDX-License-Identifier: GPL-3.0-or-later

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";
import type { components } from "@/api/schema.gen";
import { db } from "@/mocks/db";
import { mockUrl } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

/** Opens the decision model's settings, with these saved. */
async function openSettings(saved: Partial<components["schemas"]["DuplicateJudge"]> = {}) {
  await renderApp("/admin/metadata?tab=duplicates");
  Object.assign(db().judge, saved);
  const button = await screen.findByRole("button", { name: "Settings" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  return within(await screen.findByRole("dialog", { name: "Decision model" }));
}

type Dialog = Awaited<ReturnType<typeof openSettings>>;
const provider = (dialog: Dialog) => dialog.getByRole("combobox", { name: "Provider" });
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

  it.each([
    ["unchanged", "example-model-small"],
    ["with only the model changed", "example-model-large"],
  ])("saves a TypeSafe setting with its own URL and key %s, keeping the key", async (_, model) => {
    const sent: unknown[] = [];
    server.use(
      http.put(mockUrl("/system/meta/duplicate-judge"), async ({ request }) => {
        sent.push(await request.clone().json());
        return undefined; // the mock server takes it from here
      }),
    );
    const own = { kind: "typesafe", url: "http://models.local:9000", model: "example-model-small" };
    const dialog = await openSettings({ ...own, enabled: true, has_api_key: true, covers: false, origin: "admin" });
    db().judgeKey = "saved-key";
    expect(dialog.getByLabelText("URL")).toHaveValue(own.url);
    expect(dialog.getByLabelText("Model")).toHaveValue(own.model);
    expect(dialog.getByLabelText("API key")).toHaveValue("");
    if (model !== own.model) {
      await userEvent.clear(dialog.getByLabelText("Model"));
      await userEvent.type(dialog.getByLabelText("Model"), model);
    }
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // No key is sent: the service keeps the saved one for this provider and URL.
    expect(sent).toStrictEqual([{ ...own, model, enabled: true, covers: false }]);
    expect(db().judge).toMatchObject({ ...own, model, has_api_key: true });
    expect(db().judgeKey).toBe("saved-key");
  });

  it.each([
    ["the provider", async (dialog: Dialog) => userEvent.selectOptions(provider(dialog), "typesafe")],
    ["the URL", async (dialog: Dialog) => userEvent.type(dialog.getByLabelText("URL"), "/other")],
  ])("loses the saved key when %s changes and no new one is given", async (_, change) => {
    const dialog = await openSettings({ has_api_key: true });
    db().judgeKey = "saved-key";
    await change(dialog);
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(db().judge).toMatchObject({ origin: "admin", has_api_key: false }));
    expect(db().judgeKey).toBeUndefined();
  });

  it("says a saved key is kept only for the same provider and URL", async () => {
    const dialog = await openSettings({ kind: "openai", has_api_key: true });
    const key = dialog.getByLabelText("API key");
    expect(key).toHaveAccessibleDescription("A key is saved: leave empty to keep it.");
    await userEvent.selectOptions(provider(dialog), "typesafe");
    expect(key).toHaveAccessibleDescription("Stored encrypted; never shown again.");
  });
});
