// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// Lists of titles on the import page, on a desktop and a small phone (and iOS Safari's
// engine): the upload of a long list, a page of it at a time, and answering several titles
// that need a choice at once, by touch or by keyboard.

/** Made-up titles; the mock server gives them outcomes by their position. */
function listFile(count: number, name: string) {
  const items = Array.from({ length: count }, (_, i) => ({
    ref: String(i + 1),
    title: `Made-up title number ${i + 1} with a name long enough to wrap on a small phone`,
    authors: ["Mina Kurosawa"],
    year: 2015,
    type: "manga",
    external_ids: [{ provider: "anilist", id: String(100000 + i) }],
    read_through: i % 7 === 0 ? 45 : 12,
  }));
  return {
    name: "list.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ name, items })),
  };
}

async function noSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function noSeriousProblems(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

for (const count of [50, 5000]) {
  test(`a list of ${count}: upload, a page at a time, answer several at once`, async ({ page, isMobile }) => {
    test.setTimeout(120_000);
    await page.goto("/settings?tab=import&mock=ready");
    await expect(page.getByText("No imports yet")).toBeVisible();
    await noSidewaysScroll(page);
    await page.getByLabel("List file").setInputFiles(listFile(count, `Shelf of ${count}`));
    await expect(page.getByTestId("import-state")).toHaveText("Ready to review", { timeout: 40_000 });
    await expect(page.getByText("List · From a file")).toBeVisible();

    const titles = page.getByRole("list", { name: "Titles" });
    await expect(titles.getByRole("listitem")).toHaveCount(25);
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`ready-${count}.png`) });
    if (count === 5000) {
      await page.getByRole("button", { name: "Next" }).click();
      await expect(page.getByText(/^26–50 of /)).toBeVisible();
      await expect(titles.getByRole("listitem")).toHaveCount(25);
    }

    await page.getByRole("tab", { name: /Needs a choice/ }).click();
    const groups = titles.getByRole("group");
    await expect(groups.first()).toBeVisible();
    // By keyboard: into a title's answers, and the arrows move between them.
    const first = groups.nth(0).getByRole("radio");
    await first.first().focus();
    await page.keyboard.press("Space");
    await expect(first.first()).toBeChecked();
    await page.keyboard.press("ArrowDown");
    await expect(first.nth(1)).toBeChecked();
    await groups.nth(1).getByText("Skip", { exact: true }).click();
    const bar = page.getByRole("region", { name: "Your answers" });
    await expect(bar).toContainText("2 answers picked");
    // The bar stays in view above the phone's bottom bar.
    await expect(bar).toBeInViewport({ ratio: 1 });
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`choices-${count}.png`) });
    if (!isMobile) await noSeriousProblems(page);
    await bar.getByRole("button", { name: "Save answers" }).click();
    await expect(page.getByText("Chose 1 title, skipped 1.")).toBeVisible();
    await expect(bar).toBeHidden();

    await page.getByRole("button", { name: "Apply import" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
    await expect(page.getByTestId("import-state")).toHaveText("Imported", { timeout: 60_000 });
    await expect(page.getByText(/with reading that still waits/)).toBeVisible();
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`applied-${count}.png`), fullPage: false });
  });
}
