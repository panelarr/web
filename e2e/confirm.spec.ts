// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Locator, type Page, test } from "@playwright/test";
import { pause } from "./pause";

// What can't be undone needs its own press: on a phone the confirm button can open right under
// the finger that asked for the question, and the second tap of a double tap mustn't answer it.

test.beforeEach(({ isMobile }) => {
  test.skip(!isMobile, "taps: the phone only");
});

/** What the page sends that changes something. */
function writes(page: Page) {
  const sent: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET" && /\/(join|join-safe|settings|confirm|apply)$/.test(pathname)) sent.push(pathname);
  });
  return sent;
}

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on screen");
  return found;
};

/** The page stops answering between the taps: before the question is painted, or once it shows. */
type Stall = "before it shows" | "once it shows";

/**
 * Two quick taps on the opener, placed where the question's confirm button appears; then one
 * more, meant, after a pause.
 */
async function doubleTap(
  page: Page,
  opener: Locator,
  confirm: Locator,
  sent: string[],
  { stall, reads = false }: { stall?: Stall; reads?: boolean } = {},
) {
  // Where the button opens.
  await opener.click();
  await expect(confirm).toBeEnabled();
  await pause(page);
  const target = await box(confirm);
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  // The opener is brought there.
  await opener.scrollIntoViewIfNeeded();
  let from = await box(opener);
  const by = target.y + target.height / 2 - (from.y + from.height / 2);
  await page.evaluate((down) => {
    const main = document.querySelector("main");
    if (!main) throw new Error("no main");
    main.style.paddingBottom = "100vh";
    if (down > 0) main.style.paddingTop = `${down + Number.parseFloat(getComputedStyle(main).paddingTop)}px`;
    else window.scrollBy(0, -down);
  }, by);
  from = await box(opener);
  const x = (Math.max(from.x, target.x) + Math.min(from.x + from.width, target.x + target.width)) / 2;
  const y = from.y + from.height / 2;
  expect(Math.abs(y - (target.y + target.height / 2))).toBeLessThan(target.height / 2);
  const before = sent.length;

  // Long enough since the last press here, too.
  await pause(page);
  if (stall) {
    await page.evaluate((shown) => {
      const block = () => {
        const until = performance.now() + 900;
        while (performance.now() < until);
      };
      window.addEventListener("click", () => (shown ? setTimeout(block, 80) : block()), { capture: true, once: true });
    }, stall === "once it shows");
  }
  // Not waited for: a stalled page answers the first one late.
  const first = page.touchscreen.tap(x, y);
  await page.waitForTimeout(150);
  // A question that reads something first is shorter meanwhile, so the second tap would land
  // beside its button (on the one that cancels): it waits for the finished question.
  if (reads) await expect(confirm).toBeEnabled();
  await Promise.all([first, page.touchscreen.tap(x, y)]);
  await pause(page);
  expect(sent.slice(before)).toEqual([]);
  // After a stall WebKit can place the second tap beside the dialog, which closes it: that's harmless.
  if (stall) return;
  await expect(confirm).toBeVisible();

  await page.touchscreen.tap(x, y);
  await expect.poll(() => sent.length).toBe(before + 1);
}

test("a double tap joins nothing: one pair", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const opener = page.getByRole("button", { name: /^Join: The Lantern Keeper/ });
  await doubleTap(page, opener, page.getByRole("dialog").getByRole("button", { name: "Join", exact: true }), sent);
});

for (const stall of ["before it shows", "once it shows"] as const) {
  test(`a double tap joins nothing: the page stalls ${stall}`, async ({ page }) => {
    const sent = writes(page);
    await page.goto("/admin/metadata?tab=joins&mock=joins");
    const opener = page.getByRole("button", { name: /^Join: The Lantern Keeper/ });
    const confirm = page.getByRole("dialog").getByRole("button", { name: "Join", exact: true });
    await doubleTap(page, opener, confirm, sent, { stall });
  });

  test(`a double tap merges nothing: the page stalls ${stall}`, async ({ page }) => {
    const sent = writes(page);
    await page.goto("/admin/metadata?tab=duplicates&mock=ready");
    await page.getByRole("list", { name: "Pairs" }).getByRole("link").first().click();
    const opener = page.getByRole("button", { name: "Merge", exact: true });
    const confirm = page.getByRole("dialog").getByRole("button", { name: "Merge for good" });
    await doubleTap(page, opener, confirm, sent, { stall });
  });
}

test("a double tap joins nothing: all safe pairs", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const opener = page.getByRole("button", { name: "Join all safe (2)" });
  await doubleTap(page, opener, page.getByRole("dialog").getByRole("button", { name: "Join 2 pairs" }), sent);
});

test("a double tap joins nothing: automatic joining", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const opener = page.getByRole("switch", { name: "Join safe pairs automatically" });
  await expect(opener).toBeEnabled();
  await doubleTap(page, opener, page.getByRole("dialog").getByRole("button", { name: "Turn on" }), sent);
});

test("a double tap merges nothing", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/admin/metadata?tab=duplicates&mock=ready");
  await page.getByRole("list", { name: "Pairs" }).getByRole("link").first().click();
  const opener = page.getByRole("button", { name: "Merge", exact: true });
  await doubleTap(page, opener, page.getByRole("dialog").getByRole("button", { name: "Merge for good" }), sent);
});

test("a double tap applies no import", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/settings?tab=import&mock=ready");
  const items = Array.from({ length: 3 }, (_, i) => ({ ref: String(i + 1), title: `Made-up title ${i + 1}` }));
  await page.getByLabel("List file").setInputFiles({
    name: "list.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ name: "Tapped shelf", items })),
  });
  await expect(page.getByTestId("import-state")).toHaveText("Ready to review", { timeout: 40_000 });
  const opener = page.getByRole("button", { name: "Apply import" });
  const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Apply" });
  await doubleTap(page, opener, confirm, sent, { reads: true });
});

test("someone quick loses no confirm", async ({ page }) => {
  const sent = writes(page);
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  await page.getByRole("button", { name: "Join all safe (2)" }).tap();
  // Straight away, without waiting for anything but the button.
  await page.getByRole("dialog").getByRole("button", { name: "Join 2 pairs" }).tap();
  await expect.poll(() => sent.length).toBe(1);
});
