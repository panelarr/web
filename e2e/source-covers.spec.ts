// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test } from "@playwright/test";

// A source that has no turn for a cover: asked again, a few times. The mock's busy-covers scenario
// refuses each cover twice, and the second series' every time.

test("a refused cover appears later without a reload, a dead one stops after a few tries", async ({ page }) => {
  const asked: string[] = [];
  page.context().on("request", (request) => {
    const ref = new URL(request.url()).searchParams.get("ref");
    if (ref && /\/sources\/[^/]+\/image$/.test(new URL(request.url()).pathname)) asked.push(ref);
  });
  await page.goto("/admin/sources/example:1001?mock=busy-covers");
  const first = page
    .getByRole("list")
    .getByRole("img", { name: /^Cover of/ })
    .first();
  await expect(first).toHaveClass(/opacity-100/, { timeout: 20_000 });
  await expect(page.getByLabel(/^No cover for/).first()).toBeVisible({ timeout: 20_000 });
  const dead = () => asked.filter((ref) => ref === "/series/1001").length;
  // The image and three tries, and no more.
  await expect.poll(dead).toBe(4);
  await page.waitForTimeout(2000);
  expect(dead()).toBe(4);
});
