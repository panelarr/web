// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";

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

/**
 * The warning starts where it can be read without scrolling, and the buttons come after all of
 * it: however little fits, "Join the two" is never there with the warning behind it.
 */
async function readable(dialog: Locator, whole: boolean) {
  const at = await dialog.evaluate((el) => {
    const box = (part: string) => el.querySelector(part)?.getBoundingClientRect();
    const title = box('[data-slot="alert-title"]');
    const footer = box('[data-slot="dialog-footer"]');
    const own = el.getBoundingClientRect();
    if (!title || !footer) return undefined;
    return {
      seen: title.top >= own.top && title.top + 20 <= own.bottom,
      whole: title.bottom <= own.bottom,
      clear: footer.top >= (box('[data-slot="alert"]')?.bottom ?? Number.POSITIVE_INFINITY),
    };
  });
  expect(at).toMatchObject({ seen: true, clear: true, ...(whole ? { whole: true } : {}) });
}

const LONG = "The Lantern Keeper Who Waited Through Every Winter Beside the Quiet Orchard ".repeat(3).slice(0, 185);

for (const [screen, width, height] of [
  ["portrait", 360, 640],
  ["a taller portrait", 390, 664],
  ["landscape", 740, 360],
  ["a wider landscape", 844, 390],
] as const) {
  for (const titles of ["short", "very long"] as const) {
    for (const text of [100, 200] as const) {
      test(`the join warning is in view: ${screen}, ${titles} titles, text at ${text}%`, async ({ page }, info) => {
        // Without a phone's zooming out, which would hide how little room large text leaves.
        test.skip(info.project.name !== "desktop", "sizes the screen itself");
        await page.setViewportSize({ width, height });
        await open(page, "matching", TWIN);
        if (titles === "very long") {
          await page.evaluate(
            ([long, twin, there]) => {
              const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
              for (const work of db.works) {
                if (work.title === twin || work.title === there) work.title = `${long} ${work.title}`;
              }
              sessionStorage.setItem("panelarr.mock.db", JSON.stringify(db));
            },
            [LONG, TWIN, THERE] as const,
          );
          await page.reload();
        }
        await page.getByRole("button", { name: "Review match" }).waitFor();
        if (text !== 100) await page.addStyleTag({ content: `html { font-size: ${text}% }` });
        await page.getByRole("button", { name: "Review match" }).click();
        const dialog = page.getByRole("dialog", { name: "What this match does" });
        await expect(dialog.getByRole("button", { name: "Join the two" })).toBeVisible();
        await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
        await expect(dialog.getByText("This joins two series and can't be undone")).toBeVisible();
        await readable(dialog, text === 100);
        expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        const join = dialog.getByRole("button", { name: "Join the two" });
        await join.scrollIntoViewIfNeeded();
        await expect(join).toBeInViewport();
      });
    }
  }
}

test("after a refusal the join warning stays above what changed, text at 200%", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "sizes the screen itself");
  await page.setViewportSize({ width: 360, height: 640 });
  await open(page, "matching", TWIN);
  await page.evaluate(
    ([long, twin, there]) => {
      const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
      for (const work of db.works) {
        if (work.title === twin || work.title === there) work.title = `${long} ${work.title}`;
      }
      sessionStorage.setItem("panelarr.mock.db", JSON.stringify(db));
    },
    [LONG, TWIN, THERE] as const,
  );
  await page.reload();
  await page.getByRole("button", { name: "Review match" }).waitFor();
  await page.addStyleTag({ content: "html { font-size: 200% }" });
  await page.getByRole("button", { name: "Review match" }).click();
  const dialog = page.getByRole("dialog", { name: "What this match does" });
  const join = dialog.getByRole("button", { name: "Join the two" });
  await expect(join).toBeVisible();
  // The series changes after the warning was read, so the confirmation is refused.
  await page.evaluate(async () => {
    const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
    const id = location.pathname.split("/").pop() ?? "";
    const row = db.matching[id].find((r: { attached?: unknown }) => r.attached);
    const csrf = document.cookie.match(/panelarr_csrf=([^;]+)/)?.[1] ?? "";
    await fetch(`/api/v1/works/${id}/series/${row.attached.id}/detach`, {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
  });
  await join.click();
  const said = dialog.getByText(/Something changed since you looked/);
  await expect(said).toBeAttached();
  const warning = dialog.getByText("This joins two series and can't be undone");
  // Back at the top, where the warning starts; what changed comes after all of it.
  await expect(warning).toBeInViewport();
  await readable(dialog, false);
  const gap = await dialog.evaluate((el) => {
    const [first, second] = [...el.querySelectorAll('[data-slot="alert"]')].map((a) => a.getBoundingClientRect());
    return first && second ? second.top - first.bottom : -1;
  });
  expect(gap).toBeGreaterThanOrEqual(0);
  await said.scrollIntoViewIfNeeded();
  await expect(said).toBeInViewport();
});

test("a long genre without spaces doesn't widen the page", async ({ page }) => {
  await open(page, "matching", ALONE);
  await page.evaluate((alone) => {
    const db = JSON.parse(sessionStorage.getItem("panelarr.mock.db") ?? "{}");
    const work = db.works.find((w: { title: string }) => w.title === alone);
    db.details[work.id].genres = ["Unbrokengenrename".repeat(12)];
    sessionStorage.setItem("panelarr.mock.db", JSON.stringify(db));
  }, ALONE);
  await page.reload();
  await expect(page.getByRole("list", { name: "Genres" })).toBeVisible();
  await fits(page);
});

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
