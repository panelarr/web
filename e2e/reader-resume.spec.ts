// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";

// A chapter opened in the middle (the library's "continue", a chapter reopened after a join):
// the first turn goes on from there, and opening never takes the saved place back.

type Mode = "single" | "double" | "vertical" | "webtoon" | "horizontal";
type Direction = "ltr" | "rtl";

/** Page 6, counted from 0 as the address does. */
const OPENED = 5;

const VIEWERS: Record<Mode, string> = {
  single: "paged-viewer",
  double: "paged-viewer",
  vertical: "strip-viewer",
  webtoon: "strip-viewer",
  horizontal: "horizontal-viewer",
};

const paged = (mode: Mode) => mode === "single" || mode === "double";

/** A chapter's address, the reader set up, and every page saved from now on. */
async function prepare(page: Page, mode: Mode, direction: Direction) {
  // Page images that arrive late, each after its own while.
  await page.goto("/catalog/ent_1001?mock=slow-pages");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  await page.getByRole("tab", { name: "Chapters" }).click();
  await page.getByRole("link", { name: /Start reading/ }).click({ timeout: 15_000 });
  await expect(page.getByTestId("strip-viewer")).toBeVisible();
  const chapter = new URL(page.url()).pathname;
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
      if (!answer.ok) throw new Error(`settings not saved: ${answer.status} ${await answer.text()}`);
    },
    { mode, direction },
  );
  const saved: number[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/progress")) saved.push(request.postDataJSON().page);
  });
  return { address: `${chapter}?page=${OPENED}`, saved };
}

/** Presses PageDown the moment the reader listens, before its settings or any page have arrived. */
async function openAndPress(page: Page, address: string) {
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector("[role=application]")) return;
      observer.disconnect();
      // Its key listener is added right after it's first painted.
      requestAnimationFrame(() =>
        setTimeout(() => {
          document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
          Object.assign(window, { pressed: true });
        }),
      );
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.goto(address);
  // The reader opens some while after the page has loaded, on a busy machine longer than a check
  // waits: what's checked starts at the press.
  await page.waitForFunction(() => "pressed" in window);
}

/**
 * Where the reader is: page by page, the number it says (from 0); scrolling, the page at the
 * screen's start edge and how far into it.
 */
async function place(page: Page, mode: Mode): Promise<number> {
  if (paged(mode)) {
    const said = await page.getByRole("application").locator("[aria-live=polite]").textContent();
    return Number(/Page (\d+)/.exec(said ?? "")?.[1] ?? 0) - 1;
  }
  return page.getByTestId(VIEWERS[mode]).evaluate((viewer, mode) => {
    const screen = viewer.getBoundingClientRect();
    const rtl = viewer.getAttribute("dir") === "rtl";
    for (const item of viewer.querySelectorAll("[data-index]")) {
      const box = item.getBoundingClientRect();
      const [before, size] =
        mode === "horizontal"
          ? [rtl ? box.right - screen.right : screen.left - box.left, box.width]
          : [screen.top - box.top, box.height];
      // Items: the chapter's start, then its pages.
      if (before > -1 && before < size - 1) return Number(item.getAttribute("data-index")) - 1 + before / size;
    }
    return -1;
  }, mode);
}

/** The first turn has gone on from the page opened at, and stays gone on once everything has loaded. */
async function goneOn(page: Page, mode: Mode, saved: number[]) {
  await expect.poll(() => place(page, mode)).toBeGreaterThan(OPENED + 0.05);
  await page.waitForTimeout(2500);
  expect(await place(page, mode)).toBeGreaterThan(OPENED + 0.05);
  expect(saved.filter((at) => at < OPENED)).toEqual([]);
}

const CASES: Array<[Mode, Direction]> = [
  ["single", "ltr"],
  ["single", "rtl"],
  ["double", "ltr"],
  ["double", "rtl"],
  ["vertical", "ltr"],
  ["webtoon", "ltr"],
  ["horizontal", "ltr"],
  ["horizontal", "rtl"],
];

for (const [mode, direction] of CASES) {
  test(`${mode} ${direction}: a key pressed as the reader opens goes on from there`, async ({ page }) => {
    const { address, saved } = await prepare(page, mode, direction);
    await openAndPress(page, address);
    await goneOn(page, mode, saved);
  });

  test(`${mode} ${direction}: opening keeps the page, and a tap goes on from it`, async ({ page }) => {
    const { address, saved } = await prepare(page, mode, direction);
    await page.goto(address);
    const viewer = page.getByTestId(VIEWERS[mode]);
    await expect(viewer).toBeVisible();
    // Everything around the page has loaded: it's still the page on screen.
    await page.waitForTimeout(2500);
    expect(Math.floor((await place(page, mode)) + 0.05)).toBe(OPENED);
    expect(saved.filter((at) => at < OPENED)).toEqual([]);
    // Scrolling sideways, opening saves nothing at all.
    if (mode === "horizontal") expect(saved).toEqual([]);

    const size = page.viewportSize() ?? { width: 0, height: 0 };
    const side = direction === "rtl" ? 0.1 : 0.9;
    const strip = mode === "vertical" || mode === "webtoon";
    // In the strip's lower third, above the bar: the bars show until the reader moves.
    await page.mouse.click(size.width * (strip ? 0.5 : side), size.height * (strip ? 0.75 : 0.5));
    await goneOn(page, mode, saved);
  });
}

// A smooth scroll takes a while to start, and setting the position meanwhile (a page arriving above)
// ends it: a key pressed before the strip is there must not depend on one.
for (const mode of ["vertical", "webtoon"] as const) {
  test(`${mode}: a key pressed before the strip is there is answered without a smooth scroll`, async ({ page }) => {
    const { address, saved } = await prepare(page, mode, "ltr");
    // A smooth scroll that never gets to start.
    await page.addInitScript(() => {
      const scrollTo = Element.prototype.scrollTo as (options: ScrollToOptions) => void;
      Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
        if (typeof options === "object" && options.behavior !== "smooth") scrollTo.call(this, options);
      } as Element["scrollTo"];
    });
    await openAndPress(page, address);
    await goneOn(page, mode, saved);
  });
}

/**
 * Holds the next smooth scroll back until `start` is called, with the time standing half a second on
 * meanwhile: a scroll late to start, as on a busy device. Setting the position ends it, as in a browser.
 */
async function lateSmoothScroll(page: Page) {
  await page.addInitScript(() => {
    const scrollTo = Element.prototype.scrollTo as (this: Element, options: ScrollToOptions) => void;
    const top = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop") as PropertyDescriptor;
    const now = performance.now.bind(performance);
    let pending: (() => void) | undefined;
    let at = 0;
    Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      if (typeof options !== "object") return;
      if (options.behavior !== "smooth") return scrollTo.call(this, options);
      at = now() + 500;
      performance.now = () => at;
      pending = () => scrollTo.call(this, options);
    } as Element["scrollTo"];
    Object.defineProperty(Element.prototype, "scrollTop", {
      ...top,
      set(this: Element, value: number) {
        pending = undefined;
        top.set?.call(this, value);
      },
    });
    window.addEventListener("start-scroll", () => {
      // Time goes on from where it stood.
      const lag = now() - at;
      performance.now = () => now() - lag;
      pending?.();
      pending = undefined;
    });
  });
  return () => page.evaluate(() => window.dispatchEvent(new Event("start-scroll")));
}

for (const mode of ["vertical", "webtoon"] as const) {
  test(`${mode}: a scroll late to start isn't ended by pages arriving meanwhile`, async ({ page }) => {
    const { address, saved } = await prepare(page, mode, "ltr");
    const start = await lateSmoothScroll(page);
    await page.goto(address);
    await expect(page.getByTestId("strip-viewer")).toBeVisible();
    await page.waitForTimeout(2500);
    await page.keyboard.press("PageDown");
    // A narrower window makes every page above the screen shorter, as one arriving can: a correction.
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    await page.setViewportSize({ width: size.width - 60, height: size.height });
    await page.waitForTimeout(500);
    await start();
    await goneOn(page, mode, saved);
  });
}

for (const direction of ["ltr", "rtl"] as const) {
  test(`single ${direction}: a swipe goes on from the page opened at`, async ({ page }) => {
    const { address, saved } = await prepare(page, "single", direction);
    await page.goto(address);
    await expect(page.getByTestId("paged-viewer")).toBeVisible();
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    const [from, to] = direction === "rtl" ? [0.2, 0.8] : [0.8, 0.2];
    await page.mouse.move(size.width * from, size.height / 2);
    await page.mouse.down();
    await page.mouse.move(size.width * to, size.height / 2, { steps: 5 });
    await page.mouse.up();
    await goneOn(page, "single", saved);
  });
}

test("another layout doesn't turn the page again", async ({ page }) => {
  const { address } = await prepare(page, "single", "ltr");
  await page.goto(address);
  await expect(page.getByTestId("paged-viewer")).toBeVisible();
  await page.keyboard.press("PageDown");
  await expect.poll(() => place(page, "single")).toBe(OPENED + 1);
  await page.keyboard.press("m");
  await page.getByRole("button", { name: /Single page/ }).click();
  await page.waitForTimeout(1500);
  // Two pages side by side now: the two that hold the page read, not the two after.
  expect(await place(page, "double")).toBe(OPENED + 1);
});

/** Sideways: the stretch of the chapter on screen, from its start edge to its end edge, as `place` counts. */
const stretch = (page: Page) =>
  page.getByTestId("horizontal-viewer").evaluate((viewer) => {
    const screen = viewer.getBoundingClientRect();
    const rtl = viewer.getAttribute("dir") === "rtl";
    const at = (edge: number) => {
      for (const item of viewer.querySelectorAll("[data-index]")) {
        const box = item.getBoundingClientRect();
        const before = rtl ? box.right - screen.right + edge : screen.left + edge - box.left;
        if (before > -1 && before < box.width - 1)
          return Number(item.getAttribute("data-index")) - 1 + before / box.width;
      }
      return Number.NaN;
    };
    return { from: at(0), to: at(screen.width - 2) };
  });

/** Lets no page image start loading until `release` is called. */
async function holdImages(page: Page) {
  await page.addInitScript(() => {
    const set = Element.prototype.setAttribute;
    let open = false;
    const waiting: Array<() => void> = [];
    const held = (value: string) => !open && /\/pages\/\d+$/.test(value);
    Element.prototype.setAttribute = function (name, value) {
      if (name === "src" && this instanceof HTMLImageElement && held(value))
        waiting.push(() => set.call(this, name, value));
      else set.call(this, name, value);
    };
    // Set both ways: React does, and so does whatever loads pages ahead.
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src") as PropertyDescriptor;
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...src,
      set(value: string) {
        if (held(value)) waiting.push(() => src.set?.call(this, value));
        else src.set?.call(this, value);
      },
    });
    window.addEventListener("release-images", () => {
      open = true;
      for (const load of waiting) load();
    });
  });
  return () => page.evaluate(() => window.dispatchEvent(new Event("release-images")));
}

for (const direction of ["ltr", "rtl"] as const) {
  test(`horizontal ${direction}: turning back goes straight there`, async ({ page }) => {
    const { address } = await prepare(page, "horizontal", direction);
    await page.goto(address.replace(/\d+$/, "8"));
    await expect(page.getByTestId("horizontal-viewer")).toBeVisible();
    await page.waitForTimeout(2500);
    for (let i = 0; i < 4; i++) {
      const before = await stretch(page);
      // A wide screen gets to the chapter's start sooner.
      if (before.from < 0) break;
      // Every place it shows on the way.
      await page.getByTestId("horizontal-viewer").evaluate((viewer) => {
        const seen: number[] = [];
        Object.assign(window, { seen });
        const watch = () => {
          if (seen.at(-1) !== Math.abs(viewer.scrollLeft)) seen.push(Math.abs(viewer.scrollLeft));
          if ((window as unknown as { seen: number[] }).seen === seen) requestAnimationFrame(watch);
        };
        watch();
      });
      await page.keyboard.press("PageUp");
      await page.waitForTimeout(1500);
      const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
      const after = await stretch(page);
      const steps = seen.slice(1).map((at, n) => at - (seen[n] ?? at));
      const turns = steps.slice(1).filter((step, n) => step * (steps[n] ?? 0) < 0).length;
      // WebKit may start a smooth scroll the wrong way (right to left), and the end is put in place.
      expect(turns, `turn ${i + 1}: ${seen.map(Math.round)}`).toBeLessThanOrEqual(2);
      expect(after.from).toBeLessThan(before.from);
      expect(after.to).toBeGreaterThan(before.from - 0.02);
    }
  });

  for (const key of ["PageDown", "PageUp"]) {
    test(`horizontal ${direction}: ${key} before the pages load skips nothing once they have`, async ({ page }) => {
      const { address, saved } = await prepare(page, "horizontal", direction);
      const release = await holdImages(page);
      await page.goto(address);
      await expect(page.getByTestId("horizontal-viewer")).toBeVisible();
      await expect.poll(async () => (await stretch(page)).from).toBeCloseTo(OPENED, 1);
      const before = await stretch(page);
      await page.keyboard.press(key);
      // Turned, and at rest.
      await page.waitForTimeout(1500);
      const turned = await stretch(page);
      await release();
      await page.waitForTimeout(2500);
      const after = await stretch(page);
      const said = JSON.stringify({ before, turned, after });
      if (key === "PageDown") {
        expect(after.from, said).toBeGreaterThan(before.from + 0.05);
        expect(after.from, said).toBeLessThan(before.to + 0.02);
        expect(saved.filter((at) => at < OPENED)).toEqual([]);
      } else {
        expect(after.from, said).toBeLessThan(before.from - 0.05);
        expect(after.to, said).toBeGreaterThan(before.from - 0.02);
      }
    });
  }
}
