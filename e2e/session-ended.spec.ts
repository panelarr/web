// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";

// The browser's own EventSource against the mock server, which ends the open stream when a
// session ends and refuses the next one, as the server does.

const ENDED = "Your session ended. Sign in again to continue.";

/** Ends the session behind the app's back, as signing out elsewhere does. */
async function endSession(page: Page) {
  const status = await page.evaluate(async () => {
    const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    const response = await fetch("api/v1/auth/logout", { method: "POST", headers: { "X-CSRF-Token": token } });
    return response.status;
  });
  expect(status).toBe(204);
}

/** Opens a page and waits until its event stream is open. */
async function openLive(page: Page, path: string) {
  const stream = page.waitForResponse((r) => r.url().endsWith("/api/v1/events") && r.status() === 200);
  await page.goto(path);
  await stream;
}

async function signIn(page: Page) {
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("an idle page goes to sign-in when the session ends, and back after it", async ({ page }) => {
  await openLive(page, "/settings?tab=profile");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  await endSession(page);
  // The browser waits a few seconds before it connects again.
  await expect(page.getByText(ENDED)).toBeVisible({ timeout: 20_000 });
  await signIn(page);
  await expect(page).toHaveURL(/\/settings\?tab=profile$/);
});

test("the reader comes back to the page that was being read", async ({ page }) => {
  await openLive(page, "/catalog/ent_1000");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await page.getByRole("tab", { name: "Chapters" }).click();
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  const where = page.getByText(/^Page \d+ of \d+$/);
  await expect(where).toBeVisible();
  const address = new URL(page.url()).pathname;
  await expect(where).toHaveText(/^Page 1 of/);

  // Over before the page turn is saved: the turn is kept for after the sign-in.
  await endSession(page);
  await page.keyboard.press("ArrowLeft");
  await expect(where).toHaveText(/^Page 2 of/);
  await expect(page.getByText(ENDED)).toBeVisible({ timeout: 20_000 });
  await signIn(page);
  await expect(page).toHaveURL(new RegExp(`${address}$`));
  await expect(where).toHaveText(/^Page 2 of/);
});
