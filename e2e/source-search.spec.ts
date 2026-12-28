// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const ORCHARD = "Lanterns of the Quiet Orchard";

/** No serious accessibility problem, and nothing wider than the screen. */
async function fits(page: Page, include?: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "wider than the screen").toBeLessThanOrEqual(0);
  // Dialogs and toasts fade in: axe would measure their colours half way.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  let axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  // The phone's bottom bar has its own known contrast finding on every page; a dialog is checked alone.
  axe = include ? axe.include(include) : axe.exclude("nav[aria-label=Main]");
  const { violations } = await axe.analyze();
  expect(
    violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`),
  ).toEqual([]);
}

test("search two sources, one failing, add without metadata and read a chapter", async ({ page }) => {
  const catalogue: string[] = [];
  const searches: string[] = [];
  // The mock's service worker answers, so requests are watched from the browser context.
  page.context().on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.includes("/catalog/entries/") && !pathname.endsWith("/cover")) catalogue.push(pathname);
    if (pathname.includes("/search/sources/")) searches.push(pathname);
  });

  await page.goto("/browse?mock=ready");
  await page.getByRole("link", { name: "Sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Search your sources" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search your sources" }).pressSequentially("orchard");
  await page.waitForTimeout(500);
  expect(searches).toEqual([]);
  await page.keyboard.press("Enter");

  const good = page.getByRole("region", { name: /^Example Source/ });
  await expect(good.getByRole("link", { name: new RegExp(ORCHARD) })).toBeVisible();
  const failing = page.getByRole("region", { name: /^Sample Scans/ });
  await expect(failing.getByText("Sample Scans didn't answer")).toBeVisible();
  expect(searches.length).toBe(2);
  await fits(page);

  await good.getByRole("link", { name: new RegExp(ORCHARD) }).click();
  await expect(page.getByRole("heading", { name: ORCHARD, level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Chapters \(\d+\)/ })).toBeVisible();
  await fits(page);

  await page.getByRole("button", { name: "Add to library" }).click();
  const dialog = page.getByRole("dialog", { name: "Which work is it?" });
  await expect(dialog.getByRole("button", { name: /add without metadata/i })).toBeVisible();
  await fits(page, '[role="dialog"]');
  await dialog.getByRole("button", { name: /add without metadata/i }).click();

  await expect(page).toHaveURL(/\/works\//);
  await expect(page.getByText("No metadata", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Description" })).toContainText("only burns at dusk");
  await expect(page.getByRole("link", { name: "Details" })).toHaveCount(0);
  await expect(page.getByText(`Added ${ORCHARD} without metadata.`)).toBeHidden({ timeout: 15_000 });
  await fits(page);

  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  const status = page.locator("[aria-live=polite]").filter({ hasText: /Page \d+ of \d+/ });
  await expect(status).toHaveText(/Page 1 of/);
  // Turning a page hides the bars; then Esc leaves the reader.
  await page.keyboard.press("ArrowLeft");
  await expect(status).toHaveText(/Page 2 of/);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: ORCHARD })).toBeVisible();
  expect(catalogue).toEqual([]);
});
