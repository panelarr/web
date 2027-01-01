// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// The two update buttons, the running update and its page, a long list, and the schedule.

async function fits(page: Page) {
  await page.waitForLoadState("networkidle");
  // Against the screen's width: a phone's layout viewport grows with what overflows it.
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
}

async function accessible(page: Page) {
  await fits(page);
  const results = await new AxeBuilder({ page }).include("main").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

for (const theme of ["light", "dark"] as const) {
  test(`updates going on, earlier ones and the schedule are accessible (${theme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.goto("/updates?mock=updating");
    await expect(page.getByRole("region", { name: "Your reading update" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Reading update for everyone" })).toHaveCount(0);
    await accessible(page);
    await page.getByRole("link", { name: "Running and past updates" }).press("Enter");
    await expect(page.getByRole("link", { name: /Your reading update/ })).toBeVisible();
    await accessible(page);
    await page.getByRole("link", { name: /Your reading update/ }).press("Enter");
    await expect(page.getByRole("list", { name: "Series in this update" })).toBeVisible();
    await accessible(page);
    await page.goto("/admin/schedule");
    await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
    await accessible(page);
  });
}

test("start an update with the keyboard, follow it and cancel it", async ({ page }) => {
  await page.goto("/?mock=ready");
  await page.goto("/catalog/ent_1001");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await expect(page.getByRole("button", { name: /yourself$/ }).first()).toBeVisible();
  await page.goto("/updates");
  await page.getByRole("button", { name: "Update everything" }).press("Enter");
  const card = page.getByRole("region", { name: "Your full update" });
  await expect(card).toBeVisible();
  await card.getByRole("link", { name: /See every series/ }).press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Your full update" })).toBeVisible();
  await fits(page);
});

test("cancel the running update", async ({ page }) => {
  await page.goto("/updates?mock=updating");
  const card = page.getByRole("region", { name: "Your reading update" });
  await card.getByRole("button", { name: "Cancel update" }).press("Enter");
  await expect(card.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Update everything" })).toHaveAttribute("aria-disabled", "false");
});

test("10,000 series: failures are found, the rest loads as asked for", async ({ page }) => {
  await page.goto("/updates/runs?mock=big-update");
  await page.getByRole("link", { name: /Full update for everyone/ }).click();
  const list = page.getByRole("list", { name: "Series in this update" });
  await expect(list.getByText("Sample Work 00001")).toBeVisible();
  // Only the rows near the screen are drawn.
  expect(await list.getByRole("listitem").count()).toBeLessThan(60);
  await page.getByRole("button", { name: "Show failures" }).click();
  await expect(list.getByText(/Its chapters couldn't be fetched/).first()).toBeVisible();
  await list.getByText("Details").first().click();
  await expect(list.getByText(/^source_failed:/).first()).toBeVisible();
  await accessible(page);
});

/** One screenful of each reason: what an admin and what somebody else is told. */
test("each reason a check failed for says what to do", async ({ page }, info) => {
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  await page.goto("/updates/runs?mock=updating");
  await page.getByRole("link", { name: /Your reading update/ }).click();
  await expect(page.getByRole("list", { name: "Series in this update" })).toBeVisible();
  // Every other line failed, each code in turn.
  const url = new URL(page.url());
  const show = async (admin: boolean) => {
    await page.evaluate((admin) => {
      const key = "panelarr.mock.db";
      const db = JSON.parse(sessionStorage.getItem(key) ?? "{}");
      Object.assign(db.updates.runs[0], { total: 20, processed: 20, failEvery: 2, waitEvery: 0, state: "finished" });
      db.users[0].role = admin ? "admin" : "user";
      db.users[0].grants.may_manage_matches = admin;
      sessionStorage.setItem(key, JSON.stringify(db));
    }, admin);
    await page.goto(`${url.pathname}?state=failed`);
    await expect(page.getByRole("list", { name: "Why they failed" })).toBeVisible();
    await accessible(page);
  };
  const list = page.getByRole("list", { name: "Series in this update" });

  await show(true);
  await expect(list.getByRole("link", { name: /^Admin → Sources/ }).first()).toBeVisible();
  await expect(list.getByRole("link", { name: /^Admin → Plugins/ }).first()).toBeVisible();
  await shot("admin");

  await show(false);
  await expect(list.getByText(/an admin can/).first()).toBeVisible();
  await expect(list.getByRole("link", { name: /^(Admin|Solvers)/ })).toHaveCount(0);
  await shot("user");
});

test("a scheduled update whose condition doesn't work leads to the settings", async ({ page }, info) => {
  await page.goto("/updates/runs?mock=updating");
  await page.getByRole("link", { name: /condition .* can't be used/ }).click();
  await expect(page.getByText(/This update didn't start/)).toBeVisible();
  await accessible(page);
  await page.screenshot({ path: info.outputPath("condition.png"), fullPage: true });
  await page.getByRole("link", { name: "Correct it in Admin → Library updates" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
});
