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
async function setUp(page: Page, mode: Mode, mock = "") {
  await page.goto(`/catalog/ent_1001${mock}`);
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
      await scrollStrip(page, 1500);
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
  // Nor does it count as the reader's move, which hides the bars.
  await expect(page.locator("[data-bars]")).toHaveAttribute("data-bars", "shown");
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

/** As offline, for saves only: none gets through until `online`. */
async function saves(page: Page, online: boolean) {
  await page.evaluate((online) => {
    const w = window as unknown as { savesFail?: boolean };
    if (w.savesFail === undefined) {
      const send = window.fetch;
      window.fetch = (input, init) =>
        w.savesFail && input instanceof Request && input.method === "PUT" && input.url.endsWith("/progress")
          ? Promise.reject(new TypeError("offline"))
          : send(input, init);
    }
    w.savesFail = !online;
  }, online);
}

/** Reads a few pages on with no save getting through, and returns the page reached. */
async function readUnsaved(page: Page) {
  await saves(page, false);
  await expect(page.locator("[data-testid$=-viewer] img").first()).toBeVisible();
  await expect(async () => {
    await scrollStrip(page, 500);
    expect(await at(page)).toBeGreaterThan(3);
  }).toPass();
  await page.waitForTimeout(2500);
  return at(page);
}

test("webtoon: a save still waiting is where it opens again, and is sent later", async ({ page }) => {
  const saved = await setUp(page, "webtoon");
  const reached = await readUnsaved(page);
  await page.goBack();
  await page.getByRole("link", { name: /Start reading|^Continue/ }).click();
  await opensThere(page, "webtoon", reached, []);
  expect(saved).toEqual([]);
  // The connection is back: leaving sends it, and it's still the place.
  await saves(page, true);
  await page.goBack();
  await expect.poll(() => saved).toEqual([reached - 1]);
  await page.getByRole("link", { name: /^Continue/ }).click();
  await opensThere(page, "webtoon", reached, saved.slice(1));
});

test("webtoon: a save still waiting never goes to the account another tab signed in to", async ({ page, context }) => {
  test.slow();
  const saved = await setUp(page, "webtoon");
  const reached = await readUnsaved(page);
  const chapter = new URL(page.url()).pathname;
  /** The session each save was sent in. */
  const sentIn: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/progress"))
      sentIn.push(request.headers()["x-csrf-token"]);
  });
  const token = async () => (await context.cookies()).find((cookie) => cookie.name === "panelarr_csrf")?.value;
  const setAside = () =>
    page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("panelarr-waiting:")).length);

  const other = await context.newPage();
  await other.goto("/");
  await expect(other.getByRole("navigation").first()).toBeVisible();
  const signIn = (username: string) => call(other, "/auth/login", "POST", { username, password: "password123" });
  await signIn("reader");
  await saves(page, true);
  // An event, as the stream brings them for whoever is signed in now.
  const { work_id, next_chapter_id } = await page.evaluate(
    async (id) => (await fetch(`/api/v1/chapters/${id}/pages`)).json(),
    chapter.split("/").pop(),
  );
  const builtAnew = page.waitForEvent("load");
  await call(page, `/works/${work_id}/progress`, "POST", { chapter_ids: [next_chapter_id], read: true });
  // The event makes the tab ask, learn that it's somebody else's now, and start afresh.
  await builtAnew;
  await expect(page.getByRole("application")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(saved).toEqual([]);
  expect(await setAside()).toBe(1);
  // The other ways a waiting save goes out: leaving, opening, and the page being hidden.
  await page.goBack();
  await expect(page.getByRole("application")).toBeHidden();
  await page.waitForTimeout(1500);
  await page.goForward();
  await expect(page.getByRole("application")).toBeVisible();
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.waitForTimeout(1000);
  expect(saved).toEqual([]);

  // The one who read it is back.
  await signIn("admin");
  const theirs = await token();
  // The tab is the other's until its pages ask again.
  await expect(async () => {
    await page.goBack();
    await expect(page.getByRole("application")).toBeHidden();
    await page.waitForTimeout(1000);
    await page.goForward();
    await expect(page.getByRole("application")).toBeVisible();
    await expect.poll(() => saved, { timeout: 2000 }).toEqual([reached - 1]);
  }).toPass({ timeout: 45_000 });
  await expect(page).toHaveURL(new RegExp(chapter));
  await expect.poll(() => at(page)).toBe(reached);
  await page.waitForTimeout(2500);
  // Once, in its owner's session, and nothing of it stays behind.
  expect(saved).toEqual([reached - 1]);
  expect(sentIn).toEqual([theirs]);
  expect(await setAside()).toBe(0);
});

for (const mode of ["vertical", "webtoon"] as const) {
  // As a screen reader, a switch or an extension scrolls: no wheel, touch, pointer or key event.
  const scrollSilently = (page: Page, by: number) =>
    page.getByTestId("strip-viewer").evaluate((strip, dy) => strip.scrollBy(0, dy), by);

  test(`${mode}: opened again and scrolled without any input, it's saved, into the next chapter too`, async ({
    page,
  }) => {
    test.slow();
    const saved = await setUp(page, mode);
    await page.evaluate(() => sessionStorage.setItem("panelarr-mock-pages", "10"));
    await page.reload();
    const reached = await read(page, mode, saved);
    await page.goBack();
    saved.length = 0;
    await page.getByRole("link", { name: /^Continue/ }).click();
    await opensThere(page, mode, reached, saved);
    // One jump and then rest: nothing later would make up for missing it.
    await scrollSilently(page, 3000);
    await expect.poll(() => saved.at(-1) ?? 0).toBeGreaterThan(reached - 1);
    const first = new URL(page.url()).pathname;
    await expect(async () => {
      await scrollSilently(page, 3000);
      expect(new URL(page.url()).pathname).not.toBe(first);
      expect(await at(page)).toBeGreaterThan(2);
    }).toPass();
    await page.waitForTimeout(2500);
    expect(saved).toContain(9);
    expect(saved.at(-1)).toBe((await at(page)) - 1);
  });

  for (const near of ["middle", "end"]) {
    test(`${mode}: pages arriving late move nothing and save nothing, near the ${near}`, async ({ page }) => {
      const saved = await setUp(page, mode, "?mock=slow-pages");
      const chapter = new URL(page.url()).pathname.split("/").pop();
      await page.goBack();
      await expect(page.getByRole("link", { name: /Start reading/ })).toBeVisible();
      // The series page hears of it once its event stream is open.
      await page.waitForTimeout(1000);
      const there = near === "end" ? 39 : 21;
      await call(page, `/chapters/${chapter}/progress`, "PUT", { page: there - 1, pages: 40 });
      saved.length = 0;
      await page.getByRole("link", { name: /^Continue/ }).click();
      await opensThere(page, mode, there, saved);
      await page.waitForTimeout(3000);
      await opensThere(page, mode, there, saved);
    });
  }
}

for (const mode of ["single", "webtoon"] as const) {
  test(`${mode}: read further on another device while open here, it opens there`, async ({ page }) => {
    const saved = await setUp(page, mode);
    const chapter = new URL(page.url()).pathname.split("/").pop();
    await read(page, mode, saved);
    await call(page, `/chapters/${chapter}/progress`, "PUT", { page: 29, pages: 40 });
    saved.length = 0;
    await page.goBack();
    await page.getByRole("link", { name: /^Continue/ }).click();
    await opensThere(page, mode, 30, saved);
    await read(page, mode, saved);
    expect(saved.filter((at) => at < 29)).toEqual([]);
  });

  test(`${mode}: the last page asked for isn't asked for again by Back and Forward`, async ({ page }) => {
    const saved = await setUp(page, mode);
    await expect(page.locator("[data-testid$=-viewer] img").first()).toBeVisible();
    await page.keyboard.press("]");
    await expect.poll(() => at(page)).toBe(1);
    await page.waitForTimeout(700);
    await page.keyboard.press("[");
    await expect.poll(() => at(page)).toBe(40);
    await expect.poll(() => new URL(page.url()).search).toBe("");
    await page.waitForTimeout(1500);
    await expect(async () => {
      await page.keyboard.press("PageUp");
      await page.waitForTimeout(700);
      expect(await at(page)).toBeLessThan(38);
    }).toPass();
    await page.waitForTimeout(2500);
    const reached = await at(page);
    await page.goBack();
    await expect(page.getByRole("application")).toBeHidden();
    saved.length = 0;
    await page.goForward();
    await opensThere(page, mode, reached, saved);
  });
}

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
