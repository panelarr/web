// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

// Conditions in library views and in the update settings, on a desktop and a phone.

async function fillLibrary(page: Page) {
  // Not the library: it would make the first view before there is anything in it.
  await page.goto("/settings?mock=ready");
  await expect(page.getByRole("heading", { name: "Settings" }).first()).toBeVisible();
  await page.evaluate(async () => {
    const send = async (method: string, path: string, body: unknown) => {
      const response = await fetch(`/api/v1${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "mock-csrf-token" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    };
    for (let i = 0; i < 6; i++) await send("POST", "/library", { entry_id: `ent_${1000 + i}` });
  });
  await page.goto("/");
  await expect(page.getByText("6 works")).toBeVisible();
}

const works = (page: Page) => page.locator("main a[href^='/works/']").filter({ has: page.locator("p") });

/** Serious accessibility problems in one part of the page, once it has stopped moving. */
async function axe(page: Page, include: string) {
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((a) => a.finished),
    ),
  );
  const { violations } = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

/** The dark theme, once the colours have moved over. */
async function dark(page: Page) {
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.waitForTimeout(500);
}

async function noSidewaysScroll(page: Page) {
  const width = page.viewportSize()?.width ?? 0;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

/** Enough works to scroll, and two views of them: one with a condition that is true for all. */
async function scrollableViews(page: Page) {
  await fillLibrary(page);
  await page.evaluate(async () => {
    const send = async (path: string, body: unknown) => {
      const response = await fetch(`/api/v1${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "mock-csrf-token" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
    };
    for (let i = 6; i < 24; i++) await send("/library", { entry_id: `ent_${1000 + i}` });
    await send("/me/library-views", {
      name: "All of them",
      definition: { expression: "unread < 999", display: { layout: "list" } },
    });
  });
  await page.goto("/");
  await expect(page.getByText("24 works")).toBeVisible();
}

async function chooseAllOfThem(page: Page) {
  await page.getByRole("heading", { level: 1 }).getByRole("button").click();
  await page.getByRole(page.viewportSize()?.width === 1280 ? "menuitem" : "button", { name: /^All of them/ }).click();
}

/** Scrolls down, and from then on keeps the lowest position the page had and the fewest works it showed. */
async function scrollDownAndWatch(page: Page) {
  // The menu or sheet holds the page still until it has closed.
  await expect(page.getByRole(page.viewportSize()?.width === 1280 ? "menu" : "dialog")).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 600));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(600);
  await page.evaluate(() => {
    const seen = window as unknown as { lowest: number; fewest: number };
    const cards = () => document.querySelectorAll("main a[href^='/works/']").length;
    seen.lowest = window.scrollY;
    seen.fewest = cards();
    const look = () => {
      seen.lowest = Math.min(seen.lowest, window.scrollY);
      seen.fewest = Math.min(seen.fewest, cards());
    };
    window.addEventListener("scroll", look);
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
  });
}

const watched = (page: Page) =>
  page.evaluate(() => {
    const seen = window as unknown as { lowest: number; fewest: number };
    return { lowest: seen.lowest, fewest: seen.fewest, now: window.scrollY };
  });

test("a view with a condition: written, corrected, used, followed by reading, removed", async ({ page }, info) => {
  await fillLibrary(page);
  const all = await works(page).count();
  expect(all).toBe(6);

  await page.getByRole("button", { name: /^Filter, sort and display/ }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByText("Advanced: a condition").click();
  const field = sheet.getByRole("textbox", { name: "Show only works for which this is true" });

  await field.fill("unread = 0");
  await expect(sheet.getByText("At character 8: use == to compare")).toBeVisible();
  await sheet.getByRole("button", { name: "Go to the mistake" }).click();
  await expect(field).toBeFocused();
  expect(await field.evaluate((e: HTMLTextAreaElement) => e.value.slice(e.selectionStart, e.selectionEnd))).toBe("=");
  await axe(page, '[role="dialog"]');

  // By keyboard: an example, then Ctrl+Enter uses it.
  const example = sheet.getByRole("button", { name: /^Something unread that I have started/ });
  await example.focus();
  await page.keyboard.press("Enter");
  await expect(sheet.getByText("0 of 6 works match.")).toBeVisible();
  await field.press("Control+Enter");
  await expect(sheet.getByText("Advanced: a condition (in use)")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("0 of 6", { exact: true })).toBeVisible();
  await expect(page.getByText("Nothing matches this view's condition")).toBeVisible();
  await noSidewaysScroll(page);
  await axe(page, "main");
  await page.screenshot({ path: info.outputPath("view-empty.png") });

  // Read a chapter, as another device would; the open view follows without a reload.
  await page.evaluate(async () => {
    const get = async (path: string) => (await fetch(`/api/v1${path}`)).json();
    const { entries } = await get("/library");
    const id = entries[0].work.id;
    const { chapters } = await get(`/works/${id}/chapters`);
    const first = chapters[0].id ?? chapters[0].chapter.id;
    const response = await fetch(`/api/v1/chapters/${first}/progress`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": "mock-csrf-token" },
      body: JSON.stringify({ page: 0, pages: 1 }),
    });
    if (!response.ok) throw new Error(`progress: ${response.status}`);
  });
  await expect(works(page)).toHaveCount(1);
  await expect(page.getByText("1 of 6", { exact: true })).toBeVisible();
  // A condition that works has no notice above the works.
  await expect(page.getByRole("button", { name: "Edit condition" })).toHaveCount(0);
  await expect(page.getByText(/only works for which/i)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("view.png") });

  await dark(page);
  await page.getByRole("button", { name: /^Filter, sort and display \(1 filters on\)/ }).click();
  await expect(sheet.getByText("Advanced: a condition (in use)")).toBeVisible();
  await field.fill("started && unred > 0");
  await expect(sheet.getByText(/At character 12:/)).toBeVisible();
  await sheet.getByRole("button", { name: "Go to the mistake" }).scrollIntoViewIfNeeded();
  await axe(page, '[role="dialog"]');
  await noSidewaysScroll(page);
  await page.screenshot({ path: info.outputPath("sheet-dark.png") });
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /^Filter, sort and display/ }).click();
  await sheet.getByRole("button", { name: "Remove condition" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText("6 works")).toBeVisible();
});

test("a view shown without its condition stays where it is while it is asked again", async ({ page, context }) => {
  await scrollableViews(page);

  await context.setOffline(true);
  await chooseAllOfThem(page);
  const notice = page.getByText(/Showing the view without it for now/);
  await expect(notice).toBeVisible();
  await expect(works(page).first()).toBeVisible();
  await scrollDownAndWatch(page);
  await context.setOffline(false);
  await expect(notice).toHaveCount(0);
  await page.waitForTimeout(500);
  const { lowest, now } = await watched(page);
  // The offline banner and the notice go, and the page never collapses to its top meanwhile.
  expect(lowest).toBeGreaterThan(250);
  expect(now).toBeGreaterThan(250);
});

for (const status of [500, 429]) {
  test(`a condition that failed for good with ${status} is asked again in place`, async ({ page, context }) => {
    await scrollableViews(page);
    let asked = 0;
    context.on("request", (request) => {
      if (request.url().endsWith("/library/matches")) asked++;
    });
    await page.evaluate((s) => sessionStorage.setItem("panelarr-mock-failing-matches", s), String(status));
    await chooseAllOfThem(page);
    // A failure said as an alert is the final one.
    const notice = page.locator("main [role=alert]").filter({ hasText: "Showing the view without it for now" });
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await scrollDownAndWatch(page);
    const text = page.getByText(/Showing the view without it for now/);

    const readAChapter = () =>
      page.evaluate(async () => {
        const get = async (path: string) => (await fetch(`/api/v1${path}`)).json();
        const { entries } = await get("/library");
        const id = entries[0].work.id;
        const { chapters } = await get(`/works/${id}/chapters`);
        const first = chapters[0].id ?? chapters[0].chapter.id;
        const response = await fetch(`/api/v1/chapters/${first}/progress`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": "mock-csrf-token" },
          body: JSON.stringify({ page: 0, pages: 1 }),
        });
        if (!response.ok) throw new Error(`progress: ${response.status}`);
      });
    // From the keyboard's place on the page: a click would scroll to the button.
    const tryAgain = () => page.getByRole("button", { name: "Try again" }).dispatchEvent("click");

    for (const ask of [tryAgain, readAChapter]) {
      await expect(notice).toBeVisible({ timeout: 20_000 });
      const before = asked;
      await ask();
      // Until the round has failed for good too.
      await expect.poll(() => asked, { timeout: 15_000 }).toBeGreaterThan(before + 1);
      await expect(text).toBeVisible();
      await expect(notice).toBeVisible({ timeout: 20_000 });
    }
    const { lowest, fewest, now } = await watched(page);
    expect(fewest).toBeGreaterThan(0);
    expect(lowest).toBeGreaterThan(250);
    expect(now).toBeGreaterThan(250);
    await expect(page.getByRole("button", { name: "Try again" })).toBeAttached();
  });
}

test("the update settings take a condition", async ({ page }, info) => {
  await fillLibrary(page);
  await page.goto("/admin/schedule");
  await page.getByText("Advanced: a condition").click();
  const field = page.getByRole("textbox", { name: "Must be true as well" });
  // Examples of the settings' own, and a warning when nothing matches.
  await page.getByRole("button", { name: /^Only series with at most 5 unread chapters/ }).click();
  await expect(page.getByText(/in your own library match/)).toBeVisible();
  await field.fill("unread > 999");
  await expect(page.getByText(/If that is so for everyone/)).toBeVisible();
  await noSidewaysScroll(page);
  await axe(page, "main");
  await page.getByText(/If that is so for everyone/).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("settings-nothing-matches.png") });
  await page.screenshot({ path: info.outputPath("settings-full.png"), fullPage: true });
  await field.fill("unread < 50 && !read_within(1)");
  await expect(page.getByText(/in your own library match/)).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Advanced: a condition (in use)")).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove condition" })).toBeVisible();
  await noSidewaysScroll(page);
  await axe(page, "main");
  await field.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("settings.png") });
  await dark(page);
  await axe(page, "main");
  await page.screenshot({ path: info.outputPath("settings-dark.png") });
});
