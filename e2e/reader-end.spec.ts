// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";

// Sideways scrolling on a wide screen: the last pages fit beside the end of the chapter, so the
// reader can't scroll them to the middle. The chapter is read once its last page has been shown
// to a reader going on, and not before.

type Direction = "ltr" | "rtl";

/** A wide screen: a large monitor, or a phone turned on its side. */
async function widen(page: Page, isMobile: boolean) {
  await page.setViewportSize(isMobile ? { width: 740, height: 360 } : { width: 2200, height: 900 });
}

/** The first chapter, `pages` long, the reader set to scroll sideways, and every page saved. */
async function prepare(page: Page, direction: Direction, pages: number, mock: Record<string, string> = {}) {
  await page.goto("/catalog/ent_1001?mock=ready");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  const work = new URL(page.url()).pathname;
  await page.getByRole("tab", { name: "Chapters" }).click();
  // Set before any page is fetched: one the browser already has wouldn't be asked for again.
  await page.evaluate(
    (items) => {
      for (const [key, value] of Object.entries(items)) sessionStorage.setItem(key, value);
    },
    { "panelarr-mock-pages": String(pages), ...mock },
  );
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
  const address = new URL(page.url()).pathname;
  // Away from the reader first, so it saves nothing more.
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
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
    { mode: "horizontal", direction },
  );
  const saved: number[] = [];
  const own = `/chapters/${address.split("/").pop()}/progress`;
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith(own)) saved.push(request.postDataJSON().page);
  });
  return { address, work, saved };
}

async function open(page: Page, address: string) {
  await page.goto(address);
  await expect(page.getByTestId("horizontal-viewer")).toBeVisible();
  // Everything near has loaded.
  await page.waitForTimeout(1500);
}

/** The far edge of the chapter's last page has come onto the screen. */
const lastShown = (page: Page, pages: number) =>
  page.getByTestId("horizontal-viewer").evaluate((viewer, pages) => {
    const image = viewer.querySelector<HTMLImageElement>(`img[alt="Page ${pages}"]`);
    if (!image?.complete || image.naturalWidth === 0) return false;
    const screen = viewer.getBoundingClientRect();
    const box = image.getBoundingClientRect();
    return viewer.getAttribute("dir") === "rtl"
      ? box.left >= screen.left - 2 && box.left < screen.right
      : box.right <= screen.right + 2 && box.right > screen.left;
  }, pages);

/** Turns on until the last page has been shown; until then, the chapter isn't read. */
async function turnToEnd(page: Page, pages: number, saved: number[], turn: () => Promise<void>) {
  for (let i = 0; i < 40; i++) {
    await turn();
    await page.waitForTimeout(700);
    if (await lastShown(page, pages)) break;
    expect(saved).not.toContain(pages - 1);
  }
  expect(await lastShown(page, pages)).toBe(true);
  await expect.poll(() => saved).toContain(pages - 1);
}

/** The next chapter is open, its pages there. */
async function onNextChapter(page: Page, address: string) {
  await expect(page).not.toHaveURL(new RegExp(address));
  await page.waitForTimeout(1500);
}

/** Leaving: the chapter is read, and "Continue" goes on with the next one. */
async function continuesWithNext(page: Page) {
  await page.keyboard.press("Escape");
  if (await page.getByTestId("horizontal-viewer").isVisible()) await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: /^Continue: .*Chapter 2\b/ })).toBeVisible();
}

for (const direction of ["ltr", "rtl"] as const) {
  for (const pages of [1, 2, 11]) {
    test(`wide ${direction}, ${pages} pages: the chapter is read once its last page was shown`, async ({
      page,
      isMobile,
    }) => {
      await widen(page, isMobile);
      const { address, work, saved } = await prepare(page, direction, pages);
      await page.goto(work);
      await open(page, address);
      // Opening saves nothing, however much of the chapter fits.
      expect(saved).toEqual([]);
      await turnToEnd(page, pages, saved, () => page.keyboard.press("PageDown"));
      await continuesWithNext(page);
    });
  }

  test(`wide ${direction}: taps read to the end`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 3);
    await open(page, address);
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    const side = direction === "rtl" ? 0.1 : 0.9;
    await turnToEnd(page, 3, saved, () => page.mouse.click(size.width * side, size.height / 2));
  });

  test(`wide ${direction}: opening near the end, resizing and turning back don't mark it read`, async ({
    page,
    isMobile,
  }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 11);
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    for (const at of [9, 10]) {
      await open(page, `${address}?page=${at}`);
      for (const [width, height] of [
        [size.width + 500, size.height],
        [size.width - 200, size.height - 60],
        [size.width + 200, size.height + 200],
        [size.width, size.height],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(700);
      }
      expect(saved).not.toContain(10);
    }
    await page.keyboard.press("PageUp");
    await page.waitForTimeout(2500);
    await page.setViewportSize({ width: size.width + 500, height: size.height });
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(10);
  });

  test(`wide ${direction}: turning back doesn't read a chapter that fits the screen`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2);
    await open(page, address);
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("PageUp");
      await page.waitForTimeout(700);
    }
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(1);
  });

  test(`wide ${direction}: a last page that never loaded isn't read`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-broken-page": "1" });
    await open(page, address);
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("PageDown");
      await page.waitForTimeout(700);
    }
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(1);
  });

  for (const pages of [1, 2, 11]) {
    test(`wide ${direction}, ${pages} pages: a last page arriving after the wheel reached the end is read`, async ({
      page,
      isMobile,
    }) => {
      test.skip(isMobile, "a mouse's");
      for (const width of [1280, 2200]) {
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.goto("/?mock=ready");
        const { address, saved } = await prepare(page, direction, pages, {
          "panelarr-mock-held-page": String(pages - 1),
        });
        await page.setViewportSize({ width, height: 720 });
        await open(page, address);
        await wheelToEnd(page, direction);
        expect(saved).not.toContain(pages - 1);
        await release(page);
        await expect.poll(() => saved).toContain(pages - 1);
      }
    });
  }

  test(`wide ${direction}: the wheel turned back, a last page arriving isn't read`, async ({ page, isMobile }) => {
    test.skip(isMobile, "a mouse's");
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-held-page": "1" });
    await open(page, address);
    await wheelToEnd(page, direction);
    await page.mouse.wheel(direction === "rtl" ? 100 : -100, 0);
    await page.waitForTimeout(500);
    await release(page);
    await page.setViewportSize({ width: 1600, height: 800 });
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(1);
  });

  for (const pages of [1, 2, 11]) {
    test(`wide ${direction}, ${pages} pages: opened at the end, going on to the next chapter reads it`, async ({
      page,
      isMobile,
    }) => {
      await widen(page, isMobile);
      const { address, work, saved } = await prepare(page, direction, pages);
      await page.goto(work);
      await open(page, `${address}?page=${Math.max(0, pages - 2)}`);
      expect(saved).not.toContain(pages - 1);
      await goOn(page);
      await expect.poll(() => saved).toContain(pages - 1);
      await onNextChapter(page, address);
      await continuesWithNext(page);
    });
  }

  test(`wide ${direction}: a last page loaded by trying again, going on reads the chapter`, async ({
    page,
    isMobile,
  }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-broken-page": "1" });
    await open(page, address);
    await page.evaluate(() => sessionStorage.removeItem("panelarr-mock-broken-page"));
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => lastShown(page, 2)).toBe(true);
    expect(saved).not.toContain(1);
    await goOn(page);
    await expect.poll(() => saved).toContain(1);
  });

  test(`wide ${direction}: trying again at the end turns nothing back`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-broken-page": "1" });
    await open(page, address);
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(700);
    await page.evaluate(() => sessionStorage.removeItem("panelarr-mock-broken-page"));
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => saved).toContain(1);
  });

  test(`wide ${direction}: resized while the last page loads, going on reads the chapter`, async ({
    page,
    isMobile,
  }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-held-page": "1" });
    await open(page, address);
    await page.keyboard.press("PageDown");
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    await page.setViewportSize({ width: size.width + 200, height: size.height });
    await page.waitForTimeout(700);
    await release(page);
    await expect.poll(() => lastShown(page, 2)).toBe(true);
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(1);
    await goOn(page);
    await expect.poll(() => saved).toContain(1);
  });

  test(`wide ${direction}: a last page that failed counts once the reader goes on`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, work, saved } = await prepare(page, direction, 2, { "panelarr-mock-broken-page": "1" });
    await page.goto(work);
    await open(page, address);
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(2500);
    await expect(page.getByText("Page 2 didn't load.")).toBeVisible();
    expect(saved).not.toContain(1);
    await goOn(page);
    await expect.poll(() => saved).toContain(1);
    await onNextChapter(page, address);
    await continuesWithNext(page);
  });

  test(`wide ${direction}: going on before the last page has loaded doesn't read it`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 2, { "panelarr-mock-held-page": "1" });
    await open(page, address);
    await goOn(page);
    await page.waitForTimeout(2500);
    expect(saved).not.toContain(1);
  });
}

/** The page slider, in the menu that is up when a chapter opens. */
const slider = (page: Page) => page.getByRole("slider", { name: "Page" });

for (const direction of ["ltr", "rtl"] as const) {
  for (const back of [1, 2]) {
    test(`wide ${direction}: the slider moved back by ${back} from the last page doesn't read it`, async ({
      page,
      isMobile,
    }) => {
      await widen(page, isMobile);
      const { address, saved } = await prepare(page, direction, 11);
      await open(page, `${address}?page=10`);
      const pages = slider(page);
      await expect(pages).toHaveValue("11");
      await pages.fill(String(11 - back));
      await page.waitForTimeout(2500);
      expect(saved).not.toContain(10);
    });
  }

  test(`wide ${direction}: the slider moved to the end reads the chapter`, async ({ page, isMobile }) => {
    await widen(page, isMobile);
    const { address, saved } = await prepare(page, direction, 11);
    await open(page, address);
    const pages = slider(page);
    await expect(pages).toHaveValue("1");
    await pages.fill("11");
    await expect.poll(() => saved).toContain(10);
  });
}

const goOn = (page: Page) => page.getByRole("button", { name: "Read the next chapter" }).click();

const release = (page: Page) => page.evaluate(() => sessionStorage.removeItem("panelarr-mock-held-page"));

/** Turns a real wheel until the pages move no further. */
async function wheelToEnd(page: Page, direction: Direction) {
  const size = page.viewportSize() ?? { width: 0, height: 0 };
  await page.mouse.move(size.width / 2, size.height / 2);
  const at = () => page.getByTestId("horizontal-viewer").evaluate((viewer) => viewer.scrollLeft);
  let last = Number.NaN;
  for (let i = 0; i < 40 && (await at()) !== last; i++) {
    last = await at();
    await page.mouse.wheel(direction === "rtl" ? -600 : 600, 0);
    await page.waitForTimeout(400);
  }
}

test("a tall screen reads to the end too", async ({ page, isMobile }) => {
  test.skip(!isMobile, "the phone as it is");
  const { address, work, saved } = await prepare(page, "ltr", 2);
  await page.goto(work);
  await open(page, address);
  expect(saved).toEqual([]);
  await turnToEnd(page, 2, saved, () => page.keyboard.press("PageDown"));
});

test("the mouse wheel reads to the end", async ({ page, isMobile }) => {
  test.skip(isMobile, "a desktop's");
  for (const pages of [1, 11]) {
    const { address, saved } = await prepare(page, "ltr", pages);
    await open(page, address);
    await widen(page, false);
    await page.mouse.move(640, 360);
    await turnToEnd(page, pages, saved, () => page.mouse.wheel(600, 0));
    await page.goto("/?mock=ready");
  }
});
