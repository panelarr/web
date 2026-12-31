// SPDX-License-Identifier: GPL-3.0-or-later

import type { Page } from "@playwright/test";

/**
 * Scrolls the reader's long strip, the same in every engine (mobile WebKit has no mouse wheel).
 * The wheel event is the reader's hand, without which a strip opened where they left off reports
 * nothing; and at its very start, where there is nothing to scroll up, it says they tried.
 */
export async function scrollStrip(page: Page, by: number): Promise<void> {
  await page.getByTestId("strip-viewer").evaluate((strip, dy) => {
    strip.dispatchEvent(new WheelEvent("wheel", { deltaY: dy, bubbles: true }));
    strip.scrollBy(0, dy);
  }, by);
}
