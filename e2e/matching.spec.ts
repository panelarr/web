// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const ALONE = "Lanterns of the Quiet Orchard";
const TWIN = "Tourou no Bannin";
const THERE = "The Lantern Keeper";
const FREE = "Paper Kites Over Harbor Town";

/** No serious accessibility problem, and nothing wider than the screen. */
async function fits(page: Page, include?: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "wider than the screen").toBeLessThanOrEqual(0);
  // Dialogs and toasts fade in: axe would measure their colours half way.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  let axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  // The phone's bottom bar has its own known contrast finding on every page; a dialog is checked alone.
  axe = include ? axe.include(include) : axe.exclude("nav[aria-label=Main]");
  const { violations } = await axe.analyze();
  expect(
    violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`),
  ).toEqual([]);
}

/** A series' page, from the library. */
async function open(page: Page, scenario: "matching" | "matching-fixer", title: string) {
  await page.goto(`/?mock=${scenario}`);
  await page
    .getByRole("paragraph")
    .filter({ hasText: new RegExp(`^${title}$`) })
    .click();
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`match in place, by keyboard (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await open(page, "matching", ALONE);
    await fits(page);
    await page.getByRole("button", { name: "Match", exact: true }).focus();
    await page.keyboard.press("Enter");
    const pick = page.getByRole("dialog", { name: "Match to the catalogue" });
    await pick.getByRole("searchbox", { name: "Search the catalogue" }).fill(FREE);
    const choose = pick.getByRole("button", { name: `Choose ${FREE}` });
    await expect(choose).toBeVisible();
    await fits(page, '[role="dialog"]');
    await choose.press("Enter");
    const confirm = page.getByRole("dialog", { name: "What this match does" });
    // The view changed under the focus: it is on the heading that says what is shown now.
    await expect(confirm.getByRole("heading", { name: "What this match does" })).toBeFocused();
    await expect(confirm.getByText(/No two series are joined/)).toBeVisible();
    await fits(page, '[role="dialog"]');
    await confirm.getByRole("button", { name: "Match", exact: true }).press("Enter");
    await expect(page.getByRole("heading", { name: FREE, level: 1 })).toBeVisible();
    await expect(page.getByText(/^Matched to the catalogue on/)).toBeVisible();
    await fits(page);
  });
}

for (const [who, scenario] of [
  ["an admin", "matching"],
  ["a user who fixes matches", "matching-fixer"],
] as const) {
  test(`${who} matches onto a series that exists, and the old address leads there`, async ({ page }) => {
    await open(page, scenario, TWIN);
    const old = page.url();
    const possible = page.getByRole("region", { name: "Possible match" });
    await expect(possible).toContainText(THERE);
    await fits(page);
    await possible.getByRole("button", { name: "Review match" }).click();
    const dialog = page.getByRole("dialog", { name: "What this match does" });
    await expect(dialog.getByText("This joins two series and can't be undone")).toBeVisible();
    await expect(dialog).toContainText(`becomes part of “${THERE}”, which stays`);
    await fits(page, '[role="dialog"]');
    await dialog.getByRole("button", { name: "Join the two" }).click();
    await expect(page.getByRole("heading", { name: THERE, level: 1 })).toBeVisible({ timeout: 20_000 });
    const stayed = page.url();
    expect(stayed).not.toBe(old);

    await page.goto(old);
    await expect(page.getByRole("heading", { name: THERE, level: 1 })).toBeVisible();
    await expect(page).toHaveURL(stayed.split("?")[0] ?? stayed);
  });
}

test("what waits for an admin is in the joining list", async ({ page }) => {
  await open(page, "matching", ALONE);
  // Asked for by somebody else, as the server would have it.
  await page.evaluate(() => {
    const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
    const work = db.works.find((w: { unmatched?: boolean; title: string }) => w.title.startsWith("Lanterns"));
    db.entryRequests[work.id] = { entry_id: "ent_1003", asked_at: "2026-12-01T00:00:00Z", state: "waiting" };
    sessionStorage.setItem("panelarr.mock.db", JSON.stringify(db));
  });
  await page.goto("/admin/metadata?tab=joins");
  const waiting = page.getByRole("region", { name: "Matches waiting for you" });
  await expect(waiting.getByRole("button", { name: `Review: ${ALONE}` })).toBeVisible();
  await fits(page);
  await waiting.getByRole("button", { name: `Decline: ${ALONE}` }).click();
  const question = page.getByRole("alertdialog");
  await fits(page, '[role="alertdialog"]');
  await question.getByRole("button", { name: "Decline" }).click();
  await expect(waiting).toBeHidden();
});
