// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Locator, type Page, test } from "@playwright/test";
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
async function openPaged(page: Page, mock: Record<string, string> = {}) {
  await page.goto("/catalog/ent_1000?mock=ready");
  // Before any page is fetched: one the browser already has wouldn't be asked for again.
  await page.evaluate((items) => {
    for (const [key, value] of Object.entries(items)) sessionStorage.setItem(key, value);
  }, mock);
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

/** Saves the reader settings and opens the chapter anew with them. */
async function readAs(page: Page, settings: Record<string, string>) {
  await page.evaluate(async (body) => {
    const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    const answer = await fetch("/api/v1/me/reader-settings/global", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify(body),
    });
    if (!answer.ok) throw new Error(`settings not saved: ${answer.status}`);
  }, settings);
  // The mock keeps what was saved, at an address without a scenario.
  await page.goto(new URL(page.url()).pathname);
}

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
      await readAs(page, { mode, direction });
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

/** The keys that read on and back, and which way a drag that reads on goes. */
const ways = (direction: string) =>
  direction === "rtl"
    ? { on: "ArrowLeft", back: "ArrowRight", drag: 1 }
    : { on: "ArrowRight", back: "ArrowLeft", drag: -1 };

/** A press of the mouse at a point, moved by some pixels before it's let go. */
async function drag(page: Page, x: number, y: number, by: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  if (by) await page.mouse.move(x + by, y, { steps: 5 });
  await page.mouse.up();
}

async function middle(button: Locator) {
  const box = await button.boundingBox();
  if (!box) throw new Error("no button");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

for (const mode of ["single", "double"]) {
  for (const direction of ["ltr", "rtl"]) {
    test(`${mode} ${direction}: a mouse presses the buttons at a chapter's start and end`, async ({ page }) => {
      await openPaged(page);
      await readAs(page, { mode, direction });
      const status = page.getByRole("application").locator("[aria-live=polite]");
      await expect(status).toHaveText(/^Page 1 of \d+$/);
      const first = chapterOf(page.url());
      const reader = new URL(page.url()).pathname;
      const leave = page.getByRole("link", { name: "Back to the chapters" });
      const { on, back } = ways(direction);
      const toEnd = async () => {
        await page.keyboard.press("End");
        await expect(status).toHaveText(/^Page (\d+) of \1$|^End of the chapter$/);
        await pause(page);
        await page.keyboard.press(on);
        await expect(status).toHaveText("End of the chapter");
        await pause(page);
      };
      const toStart = async () => {
        await page.keyboard.press("Home");
        await expect(status).toHaveText(/^Page 1 of \d+$/);
        await pause(page);
        await page.keyboard.press(back);
        await expect(status).toHaveText("Start of the chapter");
        await pause(page);
      };

      // The start screen's way out.
      await toStart();
      await leave.click();
      await expect(page.getByRole("tab", { name: "Chapters" })).toBeVisible();
      await page.goto(reader);
      await expect(status).toHaveText(/^Page 1 of \d+$/);

      // On to the next chapter, and back to this one, from their screens.
      await toEnd();
      await page.getByRole("button", { name: "Read the next chapter" }).click();
      await expect.poll(() => chapterOf(page.url())).not.toBe(first);
      await expect(status).toHaveText(/^Page 1 of \d+$/);
      await pause(page);
      await toStart();
      await page.getByRole("button", { name: "Read the previous chapter" }).click();
      await expect.poll(() => chapterOf(page.url())).toBe(first);
      await expect(status).toHaveText(/^Page \d+ of \d+$/);
      await pause(page);

      // The end screen's way out.
      await toEnd();
      await leave.click();
      await expect(page).toHaveURL(/\/works\//);
    });
  }
}

for (const direction of ["ltr", "rtl"]) {
  test(`${direction}: beside its buttons, and dragged from them, a page still turns`, async ({ page }) => {
    await openPaged(page);
    await readAs(page, { mode: "single", direction });
    const status = page.getByRole("application").locator("[aria-live=polite]");
    await expect(status).toHaveText(/^Page 1 of \d+$/);
    const first = chapterOf(page.url());
    const bars = page.locator("[data-bars]");
    const next = page.getByRole("button", { name: "Read the next chapter" });
    const leave = page.getByRole("link", { name: "Back to the chapters" });
    const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
    const { on, drag: forward } = ways(direction);
    await page.keyboard.press("End");
    await expect(status).toHaveText(/^Page (\d+) of \1$/);
    await pause(page);
    const last = (await status.textContent()) ?? "";

    // A drag beside the buttons turns on.
    await drag(page, width / 2, height / 4, forward * width * 0.4);
    await expect(status).toHaveText("End of the chapter");
    await pause(page);

    // A click beside them brings or hides the bars, and turns nothing.
    const shown = (await bars.getAttribute("data-bars")) ?? "";
    await page.mouse.click(width / 2, height / 4);
    await expect(bars).not.toHaveAttribute("data-bars", shown);
    await expect(status).toHaveText("End of the chapter");

    // Dragged from a button or the link, the page turns back and nothing is pressed.
    for (const control of [next, leave]) {
      await pause(page);
      const from = await middle(control);
      // Far enough to turn, and for the button still to be under the mouse when it's let go.
      for (const by of [40, width * 0.4]) {
        await drag(page, from.x, from.y, -forward * by);
        await pause(page);
        if ((await status.textContent()) !== "End of the chapter") break;
      }
      await expect(status).toHaveText(last);
      expect(chapterOf(page.url())).toBe(first);
      await pause(page);
      await page.keyboard.press(on);
      await expect(status).toHaveText("End of the chapter");
    }

    // Let go over a bar, where the viewer doesn't hear it: the mouse drags nothing afterwards.
    await pause(page);
    if ((await bars.getAttribute("data-bars")) === "hidden") await page.mouse.click(width / 2, height / 4);
    await expect(bars).toHaveAttribute("data-bars", "shown");
    await pause(page);
    const pressed = await middle(next);
    await page.mouse.move(pressed.x, pressed.y);
    await page.mouse.down();
    await page.mouse.move(pressed.x, 20, { steps: 8 });
    await page.mouse.up();
    await page.mouse.move(pressed.x, height / 4);
    await page.mouse.move(pressed.x - forward * width * 0.4, height / 4, { steps: 8 });
    await pause(page);
    expect(await middle(next)).toEqual(pressed);
    await expect(status).toHaveText("End of the chapter");

    // A click in a turning zone turns back.
    await pause(page);
    await page.mouse.click(direction === "rtl" ? width * 0.95 : width * 0.05, height / 2);
    await expect(status).toHaveText(last);
    await pause(page);
    await page.keyboard.press(on);
    await expect(status).toHaveText("End of the chapter");
    await pause(page);

    // A mouse that moves a little during a click still presses, and turns nothing.
    const at = await middle(next);
    await drag(page, at.x, at.y, forward * 14);
    await expect.poll(() => chapterOf(page.url())).not.toBe(first);
    await expect(status).toHaveText(/^Page 1 of \d+$/);
  });
}

for (const mode of ["single", "vertical", "webtoon"]) {
  test(`${mode}: trying a page again turns nothing`, async ({ page }) => {
    await openPaged(page, { "panelarr-mock-broken-page": "1" });
    await readAs(page, { mode });
    const status = page.getByRole("application").locator("[aria-live=polite]");
    await expect(status).toHaveText(/^Page 1 of \d+$/);
    const again = page.getByRole("button", { name: "Try again" }).first();
    const bars = page.locator("[data-bars]");
    if (mode === "single") {
      await pause(page);
      await page.keyboard.press("ArrowLeft");
      await expect(status).toHaveText(/^Page 2 of \d+$/);
    } else {
      // By hand, which hides the bars: they would cover the button on a phone.
      await scrollStrip(page, 200);
      await again.evaluate((button) => button.scrollIntoView({ block: "center" }));
      await expect(bars).toHaveAttribute("data-bars", "hidden");
    }
    await pause(page);
    const shown = (await bars.getAttribute("data-bars")) ?? "";
    const before = (await status.textContent()) ?? "";
    await page.evaluate(() => sessionStorage.removeItem("panelarr-mock-broken-page"));
    // Waits for the button to stay put: a strip moves while its pages load.
    await again.click();
    await expect(page.getByRole("img", { name: "Page 2", exact: true }).first()).toBeVisible();
    await pause(page);
    await expect(bars).toHaveAttribute("data-bars", shown);
    await expect(status).toHaveText(before);
  });
}

test.describe("with a touchscreen beside the mouse", () => {
  test.use({ hasTouch: true });

  test("a mouse let go over a bar leaves touch working", async ({ page }) => {
    await openPaged(page);
    const status = page.getByRole("application").locator("[aria-live=polite]");
    const bars = page.locator("[data-bars]");
    const next = page.getByRole("button", { name: "Read the next chapter" });
    const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
    await page.keyboard.press("End");
    await expect(status).toHaveText(/^Page (\d+) of \1$/);
    await pause(page);
    await page.keyboard.press("ArrowLeft");
    await expect(status).toHaveText("End of the chapter");
    await pause(page);
    if ((await bars.getAttribute("data-bars")) === "hidden") await page.keyboard.press("m");
    await expect(bars).toHaveAttribute("data-bars", "shown");
    await pause(page);

    const at = await middle(next);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x, 20, { steps: 8 });
    await page.mouse.up();

    // The finger comes next, before the mouse has moved again.
    await page.touchscreen.tap(width / 2, height / 4);
    await expect(bars).toHaveAttribute("data-bars", "hidden");
    await expect(status).toHaveText("End of the chapter");
  });
});

for (const direction of ["ltr", "rtl"]) {
  test(`${direction}: zoomed in, a drag from Try again pans and turns nothing`, async ({ page }) => {
    await openPaged(page, { "panelarr-mock-broken-page": "1" });
    await readAs(page, { mode: "double", direction });
    const status = page.getByRole("application").locator("[aria-live=polite]");
    await expect(status).toHaveText(/^Page 1 of \d+$/);
    await pause(page);
    await page.keyboard.press(ways(direction).on);
    const again = page.getByRole("button", { name: "Try again" });
    await expect(again).toBeInViewport();
    await expect(status).not.toHaveText(/^Page 1 of/);
    await pause(page);
    const before = (await status.textContent()) ?? "";

    // A double click just above the button zooms in and leaves it in reach.
    const small = await middle(again);
    await page.mouse.dblclick(small.x, small.y - 30);
    await expect.poll(async () => (await again.boundingBox())?.height ?? 0).toBeGreaterThan(70);
    await pause(page);

    // Towards the middle first, so the button stays on the screen.
    const inward = small.x < (page.viewportSize()?.width ?? 0) / 2 ? 100 : -100;
    for (const by of [inward, -inward]) {
      const from = await middle(again);
      await drag(page, from.x, from.y, by);
      await pause(page);
      await expect(status).toHaveText(before);
      // The page came with the mouse, by the whole way it went.
      expect(Math.abs((await middle(again)).x - from.x - by)).toBeLessThanOrEqual(2);
    }
  });

  test(`${direction}: a swipe the browser cancels turns nothing`, async ({ page }) => {
    await openPaged(page);
    await readAs(page, { mode: "single", direction });
    const status = page.getByRole("application").locator("[aria-live=polite]");
    await expect(status).toHaveText(/^Page 1 of \d+$/);
    const viewer = page.getByTestId("paged-viewer");
    const image = page.getByRole("img", { name: "Page 1", exact: true });
    const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
    const by = ways(direction).drag * width * 0.4;
    await expect(image).toBeInViewport();
    await pause(page);
    const rest = await middle(image);
    // The mouse's id, to cancel the very pointer that is pressed.
    await viewer.evaluate((element) => {
      element.addEventListener("pointerdown", (event) => {
        element.dataset.pressed = String((event as PointerEvent).pointerId);
      });
    });

    await page.mouse.move(width / 2, height / 4);
    await page.mouse.down();
    await page.mouse.move(width / 2 + by, height / 4, { steps: 8 });
    await viewer.evaluate(
      (element, at) => {
        const pointerId = Number(element.dataset.pressed);
        element.dispatchEvent(new PointerEvent("pointercancel", { pointerId, bubbles: true, ...at }));
      },
      { clientX: width / 2 + by, clientY: height / 4 },
    );
    await page.mouse.up();
    await pause(page);
    await expect(status).toHaveText(/^Page 1 of \d+$/);
    expect(await middle(image)).toEqual(rest);

    // And the next swipe turns as ever.
    await drag(page, width / 2, height / 4, by);
    await expect(status).toHaveText(/^Page 2 of \d+$/);
  });
}

test("a mouse whose release never arrived drags nothing when it moves", async ({ page }) => {
  // Ahead of the app's own listeners, so that the release can be kept from all of them.
  await page.addInitScript(() => {
    window.addEventListener(
      "pointerup",
      (event) => {
        if (document.documentElement.dataset.lose) event.stopImmediatePropagation();
      },
      true,
    );
  });
  await openPaged(page);
  await readAs(page, { mode: "single", direction: "ltr" });
  const status = page.getByRole("application").locator("[aria-live=polite]");
  await expect(status).toHaveText(/^Page 1 of \d+$/);
  const image = page.getByRole("img", { name: "Page 1", exact: true });
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  const by = ways("ltr").drag * width * 0.4;
  await expect(image).toBeInViewport();
  await pause(page);
  const rest = await middle(image);

  await page.mouse.move(width / 2, height / 4);
  await page.mouse.down();
  await page.mouse.move(width / 2 + by, height / 4, { steps: 8 });
  await expect.poll(async () => (await middle(image)).x).not.toBe(rest.x);
  await page.evaluate(() => {
    document.documentElement.dataset.lose = "yes";
  });
  await page.mouse.up();

  await page.mouse.move(width / 2 + by / 2, height / 4, { steps: 4 });
  await pause(page);
  expect(await middle(image)).toEqual(rest);
  await expect(status).toHaveText(/^Page 1 of \d+$/);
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
