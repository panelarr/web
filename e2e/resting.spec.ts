// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// A source that keeps failing: the updates page says that checks wait, and an admin follows it
// with the keyboard to the queue page, which says which source and why. Both fit a phone.
async function fits(page: Page) {
  await page.waitForLoadState("networkidle");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const results = await new AxeBuilder({ page }).include("main").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

test("checks that wait for a source, and why", async ({ page }) => {
  await page.goto("/updates?mock=resting-source");
  await expect(page.getByText(/312 checks wait for a source that isn't answering/)).toBeVisible();
  await fits(page);
  await page.getByRole("link", { name: "See which source and why" }).press("Enter");
  const section = page.getByRole("region", { name: "Sources that aren't answering" });
  await expect(section.getByText("Sample Scans · Chapter checks")).toBeVisible();
  await expect(section.getByText(/Panelarr tries again at .*; 312 checks wait for it\./)).toBeVisible();
  await fits(page);
});
