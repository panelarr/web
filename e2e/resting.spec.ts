// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// A source that keeps failing: the updates page says that checks wait, and an admin follows it
// with the keyboard to the queue page, which says which source and why. Both fit a phone.
async function fits(page: Page) {
  await page.waitForLoadState("networkidle");
  // Against the screen's width: a phone's layout viewport grows with what overflows it.
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  const results = await new AxeBuilder({ page }).include("main").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

test("checks that wait for a source, and why", async ({ page }) => {
  await page.goto("/updates?mock=resting-source");
  await expect(page.getByText(/312 checks wait for a source that keeps failing/)).toBeVisible();
  await fits(page);
  await page.getByRole("link", { name: "See which source and why" }).press("Enter");
  const section = page.getByRole("region", { name: "Sources that keep failing" });
  await expect(section.getByText("Sample Scans · Chapter checks")).toBeVisible();
  await expect(section.getByText(/Panelarr tries again at .*; 312 checks wait for it\./)).toBeVisible();
  await fits(page);
});

test("a long source name without spaces doesn't widen a work's sources", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/catalog/ent_1001?mock=ready");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  // The mock's search saves its state when it ends, which would undo the rename below.
  await expect(page.getByRole("button", { name: /yourself$/ }).first()).toBeVisible();
  await expect(page.getByText("Searching…")).toHaveCount(0, { timeout: 30_000 });
  const name = "SampleScans".repeat(11);
  await page.evaluate((long) => {
    const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
    for (const row of db.matching[location.pathname.split("/").pop() ?? ""]) row.source.name = long;
    sessionStorage.setItem("panelarr.mock.db", JSON.stringify(db));
  }, name);
  await page.reload();
  await expect(page.getByRole("button", { name: `Search ${name} yourself` }).first()).toBeVisible();
  await fits(page);
});
