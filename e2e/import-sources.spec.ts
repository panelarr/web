// SPDX-License-Identifier: GPL-3.0-or-later

import { gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// Sources that don't answer or are busy during an import, on a desktop and a phone: matching
// again before apply, a busy choice sent again after it, and asking for the series imported
// without their source. The mock's silent-source scenario plays the sources.

/** Nothing wider than the screen (a phone's emulation widens `innerWidth` to fit, so not that). */
async function noSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * The same screen with text at 200 % on a 360 px phone. A phone's emulation widens its layout
 * to fit, so the desktop project sizes the screen itself.
 */
async function noSidewaysScrollWithLargeText(page: Page) {
  if (test.info().project.name !== "desktop") return;
  const size = page.viewportSize() as { width: number; height: number };
  await page.setViewportSize({ width: 360, height: 740 });
  const style = await page.addStyleTag({ content: "html { font-size: 200% }" });
  await noSidewaysScroll(page);
  await style.evaluate((el) => (el as Element).remove());
  await page.setViewportSize(size);
}

test("match again, apply, send a busy choice again and ask the sources again", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("/settings?tab=import&mock=silent-source");
  await expect(page.getByText("No imports yet")).toBeVisible();
  await page.getByLabel("Backup file").setInputFiles({
    name: "library.tachibk",
    mimeType: "application/octet-stream",
    buffer: gzipSync(Buffer.from(`made-up backup ${test.info().project.name}`)),
  });
  const state = page.getByTestId("import-state");
  await expect(state).toHaveText("Ready to review", { timeout: 30_000 });

  // Before apply: the series a source didn't answer for.
  await page.getByRole("tab", { name: /Needs a choice/ }).click();
  await expect(page.getByText(/A source didn't answer for 1 of them/)).toBeVisible();
  await noSidewaysScroll(page);
  await noSidewaysScrollWithLargeText(page);
  await page.getByRole("button", { name: "Match again (1)" }).click();
  await expect(state).toHaveText("Ready to review", { timeout: 30_000 });
  await expect(page.getByRole("button", { name: /Match again/ })).toHaveCount(0);
  await expect(page.getByText(/Matched again: every source asked has answered/)).toBeVisible();

  await page.getByRole("button", { name: "Apply import" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Apply", exact: true }).click();
  await expect(state).toHaveText("Imported", { timeout: 60_000 });

  // After apply: the counts first, then the series without their source.
  const without = page.getByRole("region", { name: "Without their source" });
  await expect(without).toContainText("3 series imported without their source");
  await noSidewaysScrollWithLargeText(page);

  // A busy source: the choice is sent again until it gets through.
  const rows = page.getByRole("list", { name: "Series" });
  await rows.getByRole("radio", { name: /Glass Sea/ }).click();
  await page.getByRole("button", { name: "Add 1 series to library" }).click();
  await expect(page.getByText(/A source is busy: sending 1 answer again/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await noSidewaysScroll(page);
  await noSidewaysScrollWithLargeText(page);
  await expect(page.getByText(/A source is busy/)).toHaveCount(0, { timeout: 30_000 });
  await expect(rows.getByText("Saved", { exact: true })).toBeVisible();

  await without.getByRole("button", { name: "Show which" }).click();
  await expect(page.getByRole("list", { name: "Series without their source" }).getByRole("listitem")).toHaveCount(3);
  await noSidewaysScroll(page);
  const axe = await new AxeBuilder({ page }).include('[aria-label="Without their source"]').analyze();
  expect(axe.violations).toEqual([]);

  await without.getByRole("button", { name: "Ask the sources again" }).click();
  await expect(without.getByText(/2 no longer wait, 1 series still does/)).toBeVisible({ timeout: 30_000 });
  await without.getByRole("button", { name: "Ask the sources again" }).click();
  await expect(without.getByText("Asked again: the series no longer waits for its source.")).toBeVisible({
    timeout: 30_000,
  });
  await noSidewaysScroll(page);
});
