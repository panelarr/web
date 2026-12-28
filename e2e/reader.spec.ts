// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";
import { scrollStrip } from "./strip";

/** A webtoon-type work in the library, opened in the reader (a long strip by its type). */
async function openStrip(page: Page) {
  await page.goto("/catalog/ent_1001?mock=ready");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  // Adding it moves on to the series in the library, on its sources; its chapters are a tab away.
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await page.getByRole("tab", { name: "Chapters" }).click();
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
}

const chapterOf = (url: string) => /\/read\/([^/?]+)/.exec(url)?.[1];

test("a long strip reads on into the next chapter, without a click", async ({ page }) => {
  await openStrip(page);
  const strip = page.getByTestId("strip-viewer");
  const status = page.getByRole("application").locator("[aria-live=polite]");
  const first = chapterOf(page.url());

  // The chapter's start is a small band, not a screen: the first page is right there.
  const band = await page.locator("[data-reader-edge=start]").boundingBox();
  expect(band?.height ?? 999).toBeLessThan(200);
  await expect(page.getByRole("img", { name: "Page 1", exact: true })).toBeVisible();

  // Scroll on: the pages follow one another, then the next chapter's.
  for (let i = 0; i < 80 && chapterOf(page.url()) === first; i++) {
    await scrollStrip(page, 700);
    await page.waitForTimeout(120);
  }
  expect(chapterOf(page.url())).not.toBe(first);
  await expect(status).toHaveText(/Page \d+ of \d+|Start of the chapter/);
  // Only a band between them, with the chapter that ended.
  await expect(strip.locator("[data-reader-edge=end]").first()).toContainText("End of");

  // Leaving: the work goes on from the new chapter, the first one read.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: /Continue/ })).toBeVisible();
});

test("scrolling up past a chapter's start loads the one before it", async ({ page }) => {
  await openStrip(page);
  const first = chapterOf(page.url());
  for (let i = 0; i < 80 && chapterOf(page.url()) === first; i++) {
    await scrollStrip(page, 700);
    await page.waitForTimeout(120);
  }
  const second = chapterOf(page.url());
  expect(second).not.toBe(first);
  // Open the second chapter on its own, then scroll up into the first.
  await page.goto(`/read/${second}`);
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
  for (let i = 0; i < 60 && chapterOf(page.url()) === second; i++) {
    await scrollStrip(page, -700);
    await page.waitForTimeout(150);
  }
  expect(chapterOf(page.url())).toBe(first);
});

/** A manga: page by page, with a screen of its own at a chapter's end. */
async function openPaged(page: Page) {
  await page.goto("/catalog/ent_1000?mock=ready");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await page.getByRole("tab", { name: "Chapters" }).click();
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByRole("application").locator("[aria-live=polite]")).toHaveText(/^Page 1 of \d+$/);
}

test("Enter on the focused next chapter button presses it", async ({ page }) => {
  await openPaged(page);
  const status = page.getByRole("application").locator("[aria-live=polite]");
  const first = chapterOf(page.url());
  await page.keyboard.press("End");
  await expect(status).toHaveText(/^Page (\d+) of \1$/);
  await page.keyboard.press("Space");
  await expect(status).toHaveText("End of the chapter");
  const next = page.getByRole("button", { name: "Read the next chapter" });
  await next.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => chapterOf(page.url())).not.toBe(first);
});

test("Enter brings the hidden bars back, pressing none of their buttons", async ({ page }) => {
  await openPaged(page);
  const bars = page.locator("[data-bars]");
  const layout = page.getByRole("button", { name: /^Layout/, includeHidden: true });
  const bookmark = page.getByRole("button", { name: /bookmark/i, includeHidden: true });
  const more = page.getByRole("button", { name: "More", includeHidden: true });
  const hide = async () => {
    await page.keyboard.press("m");
    await expect(bars).toHaveAttribute("data-bars", "hidden");
  };
  const show = async () => {
    if ((await bars.getAttribute("data-bars")) === "hidden") await page.keyboard.press("m");
    await expect(bars).toHaveAttribute("data-bars", "shown");
  };
  // Every reading mode, by the layout button.
  for (const mode of ["Single page", "Double page", "Vertical scroll", "Webtoon", "Horizontal scroll"]) {
    await show();
    await expect(layout).toHaveAttribute("aria-label", `Layout: ${mode} (switch)`);
    for (const button of [bookmark, layout, more]) {
      await show();
      const name = await button.getAttribute("aria-label");
      await button.focus();
      await hide();
      await page.keyboard.press("Enter");
      await expect(bars).toHaveAttribute("data-bars", "shown");
      await expect(button).toHaveAttribute("aria-label", name ?? "");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
    // By the keyboard: on a phone the message about the last switch lies over the button.
    await show();
    await layout.focus();
    await page.keyboard.press("Enter");
    // The new viewer hides the bars once it has found its place.
    await page.waitForTimeout(1000);
  }
});

test("the More menu's keys stay in it", async ({ page }) => {
  await openPaged(page);
  const status = page.getByRole("application").locator("[aria-live=polite]");
  const bars = page.locator("[data-bars]");
  const more = page.getByRole("button", { name: "More", includeHidden: true });
  const awake = page.getByRole("menuitemcheckbox", { name: "Keep the screen on" });
  await more.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  const was = await awake.getAttribute("aria-checked");
  await awake.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(bars).toHaveAttribute("data-bars", "shown");
  await expect(status).toHaveText(/^Page 1 of \d+$/);
  await more.click();
  await expect(awake).not.toHaveAttribute("aria-checked", was ?? "");
});
