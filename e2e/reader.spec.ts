// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";
import { pause } from "./pause";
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

/** The controls Tab stops at that are on a page beside the screen: none should. */
async function tabbedOffScreen(page: Page, key: "Tab" | "Shift+Tab") {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const off = new Set<string>();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press(key);
    const name = await page.evaluate(() => {
      const at = document.activeElement;
      const viewer = at?.closest("[data-testid=paged-viewer]");
      if (!at || !viewer) return null;
      const box = at.getBoundingClientRect();
      const screen = viewer.getBoundingClientRect();
      return box.right <= screen.left || box.left >= screen.right ? at.textContent : null;
    });
    if (name) off.add(name);
  }
  return [...off];
}

for (const mode of ["single", "double"]) {
  for (const direction of ["ltr", "rtl"]) {
    test(`${mode} ${direction}: the keyboard stays off the pages beside the one shown`, async ({ page }) => {
      await openPaged(page);
      await page.evaluate(
        async (settings) => {
          const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
          const answer = await fetch("/api/v1/me/reader-settings/global", {
            method: "PUT",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
            body: JSON.stringify(settings),
          });
          if (!answer.ok) throw new Error(`settings not saved: ${answer.status}`);
        },
        { mode, direction },
      );
      // The mock keeps what was saved, at an address without a scenario.
      await page.goto(new URL(page.url()).pathname);
      const status = page.getByRole("application").locator("[aria-live=polite]");
      await expect(status).toHaveText(/^Page 1 of \d+$/);
      const first = chapterOf(page.url());
      const leave = page.getByRole("link", { name: "Back to the chapters" });
      const next = page.getByRole("button", { name: "Read the next chapter" });
      const [on, back] = direction === "rtl" ? ["ArrowLeft", "ArrowRight"] : ["ArrowRight", "ArrowLeft"];

      // The start of the chapter is beside the first page.
      expect(await tabbedOffScreen(page, "Tab")).toEqual([]);
      expect(await tabbedOffScreen(page, "Shift+Tab")).toEqual([]);

      // Turned to, its link is there to be used, and gone again once turned away from.
      await page.keyboard.press(back);
      await expect(status).toHaveText("Start of the chapter");
      await leave.focus();
      await expect(leave).toBeFocused();
      await pause(page);
      await page.keyboard.press(on);
      await expect(status).toHaveText(/^Page 1 of \d+$/);
      await expect(page.locator("[data-testid=paged-viewer] :focus")).toHaveCount(0);

      // The end of the chapter, beside the last page.
      await pause(page);
      await page.keyboard.press("End");
      await expect(status).toHaveText(/^Page (\d+) of \1$|^End of the chapter$/);
      await pause(page);
      expect(await tabbedOffScreen(page, "Tab")).toEqual([]);
      await page.keyboard.press(on);
      await expect(status).toHaveText("End of the chapter");
      await next.focus();
      await expect(next).toBeFocused();

      // Back a page with the button still focused: Enter must not press it.
      await pause(page);
      await page.keyboard.press(back);
      await expect(status).toHaveText(/^Page \d+ of \d+$/);
      await pause(page);
      await page.keyboard.press("Enter");
      await pause(page);
      expect(chapterOf(page.url())).toBe(first);

      // A turn taken back before the page has slid lands on the end again, to be used.
      await page.keyboard.press(back);
      await page.keyboard.press(on);
      await expect(status).toHaveText("End of the chapter");
      await next.focus();
      await expect(next).toBeFocused();

      // Swiped to: out of reach while the finger still holds the page, then there to be pressed.
      await pause(page);
      await page.keyboard.press(back);
      await expect(status).toHaveText(/^Page \d+ of \d+$/);
      await pause(page);
      const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
      const forward = direction === "rtl" ? 1 : -1;
      await page.mouse.move(width / 2, height / 4);
      await page.mouse.down();
      await page.mouse.move(width / 2 + forward * width * 0.4, height / 4, { steps: 8 });
      const coming = page.getByRole("button", { name: "Read the next chapter", includeHidden: true });
      await coming.focus();
      await expect(coming).not.toBeFocused();
      await page.mouse.up();
      await expect(status).toHaveText("End of the chapter");
      await next.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => chapterOf(page.url())).not.toBe(first);
    });
  }
}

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
