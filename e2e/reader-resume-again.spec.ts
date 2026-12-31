// SPDX-License-Identifier: GPL-3.0-or-later

// A chapter opened again without a page load opens where the reader left off, and opening it saves
// nothing. Every move here is within the app: a reload would forget what it kept.
import { expect, type Page, test } from "@playwright/test";
import { scrollStrip } from "./strip";

type Mode = "single" | "double" | "vertical" | "webtoon" | "horizontal";
const MODES: Mode[] = ["single", "double", "vertical", "webtoon", "horizontal"];

async function call(page: Page, path: string, method: string, body: unknown) {
  await page.evaluate(
    async ([path, method, body]) => {
      const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
      const answer = await fetch(`/api/v1${path}`, {
        method: method as string,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: body as string,
      });
      if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
    },
    [path, method, JSON.stringify(body)],
  );
}

/** A series in the library, its page open, and every page saved from then on. */
async function setUp(page: Page, mode: Mode) {
  await page.goto("/catalog/ent_1001");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await call(page, "/me/reader-settings/global", "PUT", { mode, transition: "none" });
  // Long enough that reading a few pages on never reaches the end.
  await page.evaluate(() => sessionStorage.setItem("panelarr-mock-pages", "40"));
  await page.getByRole("tab", { name: "Chapters" }).click();
  const saved: number[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/progress")) saved.push(request.postDataJSON().page);
  });
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByRole("application")).toBeVisible();
  return saved;
}

/** The page the reader says it is on, counted from 1. */
async function at(page: Page): Promise<number> {
  const said = await page.getByRole("application").locator("[aria-live=polite]").textContent();
  return Number(/Page (\d+)/.exec(said ?? "")?.[1] ?? 0);
}

/** Reads a few pages on and returns the page reached, once it's saved. */
async function read(page: Page, mode: Mode, saved: number[]): Promise<number> {
  // The keys are listened for once the settings are in and a viewer is up.
  await expect(page.locator("[data-testid$=-viewer] img").first()).toBeVisible();
  const from = await at(page);
  if (mode === "vertical" || mode === "webtoon") {
    await expect(async () => {
      await scrollStrip(page, 500);
      expect(await at(page)).toBeGreaterThan(from + 2);
    }).toPass();
  } else {
    await expect(async () => {
      await page.keyboard.press("PageDown");
      await page.waitForTimeout(700);
      expect(await at(page)).toBeGreaterThan(from + 2);
    }).toPass();
  }
  // At rest, and the save behind it gone out.
  await page.waitForTimeout(2500);
  const reached = await at(page);
  expect(saved.at(-1)).toBe(reached - 1);
  return reached;
}

/** Opened again: at the page left, and nothing saved until the reader moves. */
async function opensThere(page: Page, mode: Mode, reached: number, saved: number[]) {
  await expect(page.getByRole("application")).toBeVisible();
  await expect.poll(() => at(page)).toBe(reached);
  await page.waitForTimeout(2500);
  expect(await at(page)).toBe(reached);
  // A strip scrolls to its place by itself, which is no reading.
  expect(saved, `saved on opening in ${mode}`).toEqual([]);
}

for (const mode of MODES) {
  test(`${mode}: opened again within the app, it's where it was left`, async ({ page }) => {
    const saved = await setUp(page, mode);
    const reached = await read(page, mode, saved);
    await page.goBack();
    saved.length = 0;
    await page.getByRole("link", { name: /^Continue/ }).click();
    await opensThere(page, mode, reached, saved);
    // And again, by the history's way.
    await page.goBack();
    await page.goForward();
    await opensThere(page, mode, reached, saved);
  });
}

test("webtoon: read on into the next chapter, that one opens where it was left", async ({ page }) => {
  const saved = await setUp(page, "webtoon");
  // Short, to get through the first chapter.
  await page.evaluate(() => sessionStorage.setItem("panelarr-mock-pages", "12"));
  await page.reload();
  await page.getByTestId("strip-viewer").waitFor();
  await expect(page.locator("[data-testid=strip-viewer] img").first()).toBeVisible();
  const first = new URL(page.url()).pathname;
  await expect(async () => {
    await scrollStrip(page, 2000);
    expect(new URL(page.url()).pathname).not.toBe(first);
    expect(await at(page)).toBeGreaterThan(3);
  }).toPass();
  await page.waitForTimeout(2500);
  const second = new URL(page.url()).pathname;
  const reached = await at(page);
  await page.goBack();
  saved.length = 0;
  await page.getByRole("link", { name: /^Continue/ }).click();
  await expect(page).toHaveURL(new RegExp(second));
  await opensThere(page, "webtoon", reached, saved);
});

test("webtoon: a save still waiting is where it opens again", async ({ page }) => {
  await setUp(page, "webtoon");
  // As offline: no save gets through.
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, init) =>
      input instanceof Request && input.method === "PUT" && input.url.endsWith("/progress")
        ? Promise.reject(new TypeError("offline"))
        : send(input, init);
  });
  await expect(page.locator("[data-testid=strip-viewer] img").first()).toBeVisible();
  await expect(async () => {
    await scrollStrip(page, 500);
    expect(await at(page)).toBeGreaterThan(3);
  }).toPass();
  await page.waitForTimeout(2500);
  const reached = await at(page);
  await page.goBack();
  await page.getByRole("link", { name: /Start reading|^Continue/ }).click();
  await opensThere(page, "webtoon", reached, []);
});

test("webtoon: marked unread since, it opens at the start", async ({ page }) => {
  const saved = await setUp(page, "webtoon");
  await read(page, "webtoon", saved);
  await page.goBack();
  await page.getByRole("button", { name: "Mark read" }).click();
  await page.getByRole("menuitem", { name: "Mark all as unread" }).click();
  await expect(page.getByRole("link", { name: /Start reading/ })).toBeVisible();
  saved.length = 0;
  await page.getByRole("link", { name: /Start reading/ }).click();
  await opensThere(page, "webtoon", 1, saved);
});

test("webtoon: a one-page last chapter from a longer copy is read by the first move", async ({ page }) => {
  // A manga: its pages are short enough for one to fit the screen.
  await page.goto("/catalog/ent_1000");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await call(page, "/me/reader-settings/global", "PUT", { mode: "webtoon" });
  await page.getByRole("tab", { name: "Chapters" }).click();
  await expect(page.getByRole("link", { name: /Start reading/ })).toBeVisible({ timeout: 15_000 });
  const chapter = await page.evaluate(async () => {
    const work = location.pathname.split("/").pop();
    const { chapters } = await (await fetch(`/api/v1/works/${work}/chapters?order=asc`)).json();
    return chapters.at(-1).id as string;
  });
  await call(page, `/chapters/${chapter}/progress`, "PUT", { page: 6, pages: 12 });
  await page.evaluate(() => sessionStorage.setItem("panelarr-mock-pages", "1"));
  const saved: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/progress")) saved.push(request.postDataJSON());
  });
  // Without the chapter before, which would be added above, all of this one fits a phone's screen.
  await page.addInitScript((wanted) => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return /\/chapters\/[^/]+\/pages(\?|$)/.test(url) && !url.includes(wanted)
        ? Promise.reject(new TypeError("offline"))
        : send(input, init);
    };
  }, chapter);
  await page.goto(`/read/${chapter}`);
  await expect(page.locator("[data-testid=strip-viewer] img")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(saved).toEqual([]);
  await page.getByTestId("strip-viewer").dispatchEvent("wheel", { deltaY: 100 });
  await page.getByTestId("strip-viewer").evaluate((strip) => (strip as HTMLElement).focus());
  await page.keyboard.press("PageDown");
  // Where the whole chapter fits the screen nothing scrolls, and the move itself has to say so.
  await expect.poll(() => saved).toContainEqual({ page: 0, pages: 1 });
});
