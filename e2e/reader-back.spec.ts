// SPDX-License-Identifier: GPL-3.0-or-later

// The reader's back arrow: a tap leaves for the series page at once, holding it goes back to the
// library as it was left.
import { expect, type Page, test } from "@playwright/test";

const TITLE = "Moonlit Bakery";

/** A library long enough to scroll, with the series in it. */
async function fillLibrary(page: Page) {
  await page.goto("/?mock=ready");
  await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `ent_${1000 + i}`);
    for (const entry_id of ["ent_1001", ...ids.filter((id) => id !== "ent_1001")]) {
      const response = await fetch("/api/v1/library", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entry_id }),
      });
      if (!response.ok) throw new Error(`adding ${entry_id}: ${response.status}`);
    }
  });
  // Without `?mock=`, which would start the scenario over.
  await page.goto("/");
}

const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY));

/** From the scrolled library into the series and its first chapter; says where the library was. */
async function read(page: Page): Promise<number> {
  const card = page.locator("main a[href^='/works/']").filter({ hasText: TITLE });
  await card.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 120));
  await card.scrollIntoViewIfNeeded();
  const at = await scrollY(page);
  expect(at).toBeGreaterThan(0);
  await card.click();
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
  return at;
}

const arrow = (page: Page) => page.getByRole("link", { name: "Close the reader" });

async function showBars(page: Page) {
  await expect(async () => {
    if (!(await arrow(page).isVisible())) await page.getByTestId("strip-viewer").click();
    await expect(arrow(page)).toBeInViewport({ timeout: 1_000 });
  }).toPass();
  // They slide in.
  await page.waitForTimeout(300);
}

/** Holds the arrow with the project's pointer. */
async function hold(page: Page, browserName: string, touch: boolean) {
  await showBars(page);
  const box = await arrow(page).boundingBox();
  if (!box) throw new Error("no arrow");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  if (!touch) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(800);
    await page.mouse.up();
  } else if (browserName === "chromium") {
    // A real finger, long enough for the browser's own long-press.
    const session = await page.context().newCDPSession(page);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.waitForTimeout(1_000);
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    // Playwright can't hold a finger on WebKit: the events a held one sends.
    await arrow(page).dispatchEvent("pointerdown", { button: 0, pointerType: "touch", clientX: x, clientY: y });
    await page.waitForTimeout(800);
  }
}

/** Presses the arrow for `ms` while the page is too busy to handle anything until later. */
async function pressWhileBusy(page: Page, touch: boolean, ms: number) {
  await showBars(page);
  const box = await arrow(page).boundingBox();
  if (!box) throw new Error("no arrow");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const session = touch ? await page.context().newCDPSession(page) : undefined;
  await page.mouse.move(x, y);
  if (session) await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  else await page.mouse.down();
  await page.evaluate(() => {
    setTimeout(() => {
      const end = performance.now() + 1_500;
      while (performance.now() < end);
    });
  });
  await page.waitForTimeout(ms);
  if (session) await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  else await page.mouse.up();
}

async function backInTheLibrary(page: Page, at: number) {
  await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => scrollY(page)).toBe(at);
}

/** Within a few pixels of `at`; a failure says what the reload had to go on. */
async function backAtTheKeptPlace(page: Page, at: number) {
  try {
    await expect.poll(async () => Math.abs((await scrollY(page)) - at)).toBeLessThanOrEqual(3);
  } catch (error) {
    const seen = await page.evaluate(() => ({
      // The router's own entry, written as the page was left; only read for this message.
      kept: Object.entries(sessionStorage).filter(([key]) => key.startsWith("tsr-scroll-restoration")),
      pageHeight: document.documentElement.scrollHeight,
      windowHeight: window.innerHeight,
      scrollY: window.scrollY,
    }));
    throw new Error(`not back at ${at} after the reload: ${JSON.stringify(seen)}`, { cause: error });
  }
}

test.beforeEach(async ({ page }) => {
  await fillLibrary(page);
});

test("a tap goes to the series at once", async ({ page, hasTouch }) => {
  await read(page);
  await showBars(page);
  if (hasTouch) await arrow(page).tap();
  else await arrow(page).click();
  // Well before a second tap could be waited for.
  await expect(page).toHaveURL(/\/works\/[^/?]+$/, { timeout: 2_000 });
});

test("holding goes back to the library where it was", async ({ page, browserName, hasTouch }) => {
  const at = await read(page);
  await hold(page, browserName, hasTouch);
  await backInTheLibrary(page, at);
  // And stays: the finger lifting presses nothing.
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/$/);
});

// A page just loaded can be this busy: the release and the hold's timer then wait for it together,
// and which is handled first differs by browser and by pointer.
test.describe("on a busy page", () => {
  test.skip(({ browserName, hasTouch }) => hasTouch && browserName !== "chromium", "no way to hold a finger down");

  test("a hold is still a hold", async ({ page, hasTouch }) => {
    const at = await read(page);
    await pressWhileBusy(page, hasTouch, 800);
    await backInTheLibrary(page, at);
  });

  test("a tap is still a tap", async ({ page, hasTouch }) => {
    await read(page);
    await pressWhileBusy(page, hasTouch, 100);
    await expect(page).toHaveURL(/\/works\/[^/?]+$/);
  });
});

test("holding goes back to where the library was after a reload in the reader", async ({
  page,
  browserName,
  hasTouch,
}) => {
  const at = await read(page);
  await page.reload();
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
  await hold(page, browserName, hasTouch);
  await backInTheLibrary(page, at);
});

test("a reload's scroll place isn't used again after a search", async ({ page }) => {
  await expect(page.getByRole("link").filter({ hasText: TITLE })).toHaveCount(1);
  // The router keeps a place only once its scroll event has arrived, which is later than `scrollY`
  // moving: a reload before it keeps nothing.
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        document.addEventListener("scroll", () => done(), { once: true });
        window.scrollTo(0, 400);
      }),
  );
  await page.reload();
  await backAtTheKeptPlace(page, 400);
  await page.evaluate(() => window.scrollTo(0, 0));
  // A phone has the search behind an icon.
  const search = page.getByRole("searchbox", { name: "Search your library" });
  if (!(await search.isVisible())) await page.getByRole("button", { name: "Search your library" }).click();
  await search.fill("no such work");
  await expect(page.getByRole("link").filter({ hasText: TITLE })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear the search" }).click();
  await expect(page.getByRole("link").filter({ hasText: TITLE })).toHaveCount(1);
  await page.waitForTimeout(500);
  expect(await scrollY(page)).toBe(0);
});

test("the reader's menu goes there too, by keyboard", async ({ page }) => {
  const at = await read(page);
  await showBars(page);
  await page.getByRole("button", { name: "More" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Library" }).focus();
  await page.keyboard.press("Enter");
  await backInTheLibrary(page, at);
});
