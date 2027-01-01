// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, type Page, test } from "@playwright/test";

// Titles the library has twice since their catalogue entries became one: compared, joined and
// kept apart by an admin, and an open reader following a join.

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** Asks for the first pair to be joined, as another admin's browser would. */
const joinElsewhere = (page: Page) =>
  page.evaluate(async () => {
    const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    const list = await (await fetch("/api/v1/system/joins")).json();
    const pair = list.joins.find((j: { kept: { title: string } }) => j.kept.title === "The Lantern Keeper");
    await fetch(`/api/v1/system/joins/${pair.id}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify({ revision: pair.revision }),
    });
  });

test("pairs compared, one joined by keyboard, the safe rest joined, one kept apart", async ({ page }) => {
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const list = page.getByRole("list", { name: "Pairs of titles" });
  await expect(list.getByRole("article")).toHaveCount(3);
  const first = list.getByRole("article", { name: /^The Lantern Keeper and/ });
  const stays = await first.getByRole("region", { name: "Stays" }).boundingBox();
  const goes = await first.getByRole("region", { name: "Joins it" }).boundingBox();
  // Side by side on every screen.
  expect(Math.abs((stays?.y ?? 0) - (goes?.y ?? 100))).toBeLessThan(2);
  expect(goes?.x ?? 0).toBeGreaterThan(stays?.x ?? 0);
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  await first.getByRole("button", { name: /^Join:/ }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Join these two titles?" });
  await expect(dialog).toContainText("Joining can't be undone with a button");
  await expect(dialog).toContainText("Back up the database first");
  // The warning's title is read whole, also where it needs two lines.
  const title = dialog.getByText("Joining can't be undone with a button");
  expect(await title.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await dialog.getByRole("button", { name: "Join", exact: true }).press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Joining finished" })).toBeVisible();
  await expect(list.getByRole("article")).toHaveCount(2);

  await page.getByRole("button", { name: "Join all safe (1)" }).click();
  const all = page.getByRole("dialog", { name: "Join the safe pair?" });
  await expect(all).toContainText("Back up the database first");
  await all.getByRole("button", { name: "Join 1 pair" }).click();
  await expect(list.getByRole("article")).toHaveCount(1);

  // Also on a short phone.
  const size = page.viewportSize() ?? { width: 0, height: 0 };
  if (size.width < 500) await page.setViewportSize({ width: size.width, height: 560 });
  await list.getByRole("button", { name: /^Join anyway:/ }).click();
  const anyway = page.getByRole("dialog", { name: "Join in spite of the reasons against it?" });
  await expect(anyway.getByRole("button", { name: "Join anyway" })).toBeDisabled();
  // What has to be ticked is in sight with the button, without scrolling.
  await expect(anyway.getByRole("checkbox", { name: /they are the same title/ })).toBeInViewport({ ratio: 1 });
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await page.keyboard.press("Escape");
  // Focus is back where the question was asked from.
  await expect(list.getByRole("button", { name: /^Join anyway:/ })).toBeFocused();
  const automatic = page.getByRole("switch", { name: "Join safe pairs automatically" });
  await automatic.press("Space");
  await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).press("Enter");
  await expect(automatic).toBeChecked();
  await expect(automatic).toBeFocused();
  await automatic.press("Space");
  await expect(automatic).not.toBeChecked();
  await list.getByRole("button", { name: /^Keep apart:/ }).click();
  await expect(page.getByText("No title in the library has become one with another.")).toBeVisible();

  await page.getByRole("combobox", { name: "Show" }).selectOption("joined");
  await expect(list.getByRole("article")).toHaveCount(2);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
});

test("a series page follows a join without losing its place", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 500 });
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const other = page
    .getByRole("article", { name: /^The Lantern Keeper and/ })
    .getByRole("region", { name: "Joins it" });
  await other.getByRole("link", { name: /old listing/ }).click();
  await expect(page.getByText(/^\d+ chapters/)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 400));
  const before = new URL(page.url()).pathname;
  await joinElsewhere(page);
  await expect(page).not.toHaveURL(new RegExp(before));
  await expect(page.getByText(/^\d+ chapters/)).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(400);
});

test("a long strip follows a join to the same place in the page", async ({ page }) => {
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  await expect(page.getByRole("list", { name: "Pairs of titles" })).toBeVisible();
  await page.evaluate(async () => {
    const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    await fetch("/api/v1/me/reader-settings/global", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify({ mode: "vertical" }),
    });
  });
  const other = page
    .getByRole("article", { name: /^The Lantern Keeper and/ })
    .getByRole("region", { name: "Joins it" });
  await other.getByRole("link", { name: /old listing/ }).click();
  const listening = page.waitForResponse((response) => response.url().endsWith("/api/v1/events"));
  await page
    .getByRole("button", { name: /^(Start reading|Continue)/ })
    .or(page.getByRole("link", { name: /^(Start reading|Continue)/ }))
    .first()
    .click();
  await expect(page).toHaveURL(/\/read\//);
  const before = new URL(page.url()).pathname;
  await listening;
  const strip = page.getByTestId("strip-viewer");
  const second = strip.getByRole("img", { name: "Page 2", exact: true });
  await expect(strip.getByRole("img", { name: "Page 1", exact: true })).toBeVisible();
  // Some way into the second page.
  await strip.evaluate((el) => {
    const first = el.querySelector("[data-key$=':1']") as HTMLElement;
    el.scrollTop += first.getBoundingClientRect().top - el.getBoundingClientRect().top + 250;
  });
  const top = async () => Math.round((await second.boundingBox())?.y ?? 0);
  await page.waitForTimeout(1000);
  const was = await top();

  await joinElsewhere(page);
  await expect(page).not.toHaveURL(new RegExp(before));
  await expect(second).toBeVisible();
  await page.waitForTimeout(1500);
  // Within a few pixels: the sizes around it are estimates until the pages have loaded.
  expect(Math.abs((await top()) - was)).toBeLessThanOrEqual(16);
});

test("an open reader follows a join to the chapter that stayed, on the same page", async ({ page }) => {
  await page.goto("/admin/metadata?tab=joins&mock=joins");
  const other = page
    .getByRole("article", { name: /^The Lantern Keeper and/ })
    .getByRole("region", { name: "Joins it" });
  await other.getByRole("link", { name: /old listing/ }).click();
  // The reader opens an event stream of its own: a join asked before it listens would go unheard.
  const listening = page.waitForResponse((response) => response.url().endsWith("/api/v1/events"));
  await page
    .getByRole("button", { name: /^(Start reading|Continue)/ })
    .or(page.getByRole("link", { name: /^(Start reading|Continue)/ }))
    .first()
    .click();
  await expect(page).toHaveURL(/\/read\//);
  const before = new URL(page.url()).pathname;
  const pageNumber = page.getByText(/^Page \d+ of \d+$/);
  await expect(pageNumber).toHaveText(/^Page 1 of/);
  await listening;
  // The number shows before the reader listens for keys, and a key while a page still slides is
  // ignored: press again while it still says the page before.
  for (const at of [1, 2]) {
    await expect(async () => {
      if (new RegExp(`^Page ${at} `).test((await pageNumber.textContent()) ?? "")) {
        await page.keyboard.press("PageDown");
      }
      await expect(pageNumber).toHaveText(new RegExp(`^Page ${at + 1} of`), { timeout: 2_000 });
    }).toPass();
  }

  // Another admin's browser asks for the join while this one reads.
  await joinElsewhere(page);
  await expect(page).not.toHaveURL(new RegExp(before));
  await expect(pageNumber).toHaveText(/^Page 3 of/);
  // The page was for that opening: the address doesn't ask for it again.
  await expect.poll(() => new URL(page.url()).search).toBe("");
  await expect(pageNumber).toHaveText(/^Page 3 of/);
});
