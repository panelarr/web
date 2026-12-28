// SPDX-License-Identifier: GPL-3.0-or-later

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { pause } from "./pause";

// Lists of titles on the import page, on a desktop and a small phone (and iOS Safari's
// engine): the upload of a long list, a page of it at a time, and answering several titles
// that need a choice at once, by touch or by keyboard.

/** Made-up titles; the mock server gives them outcomes by their position. */
function listFile(count: number, name: string) {
  const items = Array.from({ length: count }, (_, i) => ({
    ref: String(i + 1),
    title: `Made-up title number ${i + 1} with a name long enough to wrap on a small phone`,
    authors: ["Mina Kurosawa"],
    year: 2015,
    type: "manga",
    external_ids: [{ provider: "anilist", id: String(100000 + i) }],
    read_through: i % 7 === 0 ? 45 : 12,
  }));
  return {
    name: "list.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ name, items })),
  };
}

async function noSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

async function noSeriousProblems(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

for (const count of [50, 5000]) {
  test(`a list of ${count}: upload, a page at a time, answer several at once`, async ({ page, isMobile }) => {
    test.setTimeout(120_000);
    await page.goto("/settings?tab=import&mock=ready");
    await expect(page.getByText("No imports yet")).toBeVisible();
    await noSidewaysScroll(page);
    await page.getByLabel("List file").setInputFiles(listFile(count, `Shelf of ${count}`));
    await expect(page.getByTestId("import-state")).toHaveText("Ready to review", { timeout: 40_000 });
    await expect(page.getByText("List · From a file")).toBeVisible();

    const titles = page.getByRole("list", { name: "Titles" });
    await expect(titles.getByRole("listitem")).toHaveCount(25);
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`ready-${count}.png`) });
    if (count === 5000) {
      await page.getByRole("button", { name: "Next" }).click();
      await expect(page.getByText(/^26–50 of /)).toBeVisible();
      await expect(titles.getByRole("listitem")).toHaveCount(25);
    }

    await page.getByRole("tab", { name: /Needs a choice/ }).click();
    const groups = titles.getByRole("group");
    await expect(groups.first()).toBeVisible();
    // By keyboard: into a title's answers, and the arrows move between them.
    const first = groups.nth(0).getByRole("radio");
    await first.first().focus();
    await page.keyboard.press("Space");
    await expect(first.first()).toBeChecked();
    await page.keyboard.press("ArrowDown");
    await expect(first.nth(1)).toBeChecked();
    await groups.nth(1).getByText("Skip", { exact: true }).click();
    const rows = titles.getByRole("listitem");
    await expect(rows.nth(0).getByText("Saved")).toBeVisible();
    await expect(rows.nth(1).getByText("Saved")).toBeVisible();
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`choices-${count}.png`) });
    if (!isMobile) await noSeriousProblems(page);

    // A ready title shows the work it goes to.
    await page.getByRole("tab", { name: /Ready/ }).click();
    await expect(rows.first().getByText(/^Goes to /)).toBeVisible();
    await noSidewaysScroll(page);
    await rows.nth(1).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`matches-${count}.png`) });
    if (!isMobile) await noSeriousProblems(page);

    await page.getByRole("button", { name: "Apply import" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
    await expect(page.getByTestId("import-state")).toHaveText("Imported", { timeout: 60_000 });
    await expect(page.getByText(/with reading that still waits/)).toBeVisible();
    await noSidewaysScroll(page);
    await page.screenshot({ path: test.info().outputPath(`applied-${count}.png`), fullPage: false });
  });
}

/** A short list, previewed, on its Needs a choice tab. */
async function choosing(page: Page) {
  await page.goto("/settings?tab=import&mock=ready");
  await page.getByLabel("List file").setInputFiles(listFile(12, "Reload shelf"));
  await expect(page.getByTestId("import-state")).toHaveText("Ready to review", { timeout: 40_000 });
  // Without the scenario in the address, a reload keeps what the mock server holds.
  await page.goto(new URL(page.url()).pathname + "?outcome=needs_choice");
  return page.getByRole("list", { name: "Titles" }).getByRole("listitem");
}

test("a reload keeps saved answers, and warns about unsaved ones", async ({ page }) => {
  const rows = await choosing(page);
  await rows.nth(0).getByRole("radio").first().check();
  await expect(rows.nth(0).getByText("Saved")).toBeVisible();
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.reload();
  await expect(rows.nth(0)).toBeVisible();
  await expect(rows).toHaveCount(2);
  expect(asked).toEqual([]);

  // After apply, saving adds works, so a pick waits for the button.
  await page.getByRole("button", { name: "Apply import" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
  await expect(page.getByTestId("import-state")).toHaveText("Imported", { timeout: 60_000 });
  await rows.nth(0).getByRole("radio").first().check();
  const bar = page.getByRole("region", { name: "Your answers" });
  await expect(bar.getByRole("button", { name: "Add 1 title to library" })).toBeInViewport({ ratio: 1 });
  await noSidewaysScroll(page);
  await page.screenshot({ path: test.info().outputPath("unsaved.png") });
  await page.evaluate(() => window.location.reload());
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(bar).toContainText("1 answer not saved yet");
});

test("an import an assistant changes meanwhile is asked about with the numbers of now", async ({ page }) => {
  await choosing(page);
  await page.getByRole("button", { name: "Apply import" }).click();
  const question = page.getByRole("alertdialog");
  const going = async () => Number((await question.innerText()).match(/(\d+) titles go into/)?.[1]);
  await expect(question).toContainText("titles go into your library");
  const before = await going();
  // The assistant: another client of the same API, which no event announces.
  await page.evaluate(async () => {
    const id = window.location.pathname.split("/").at(-1);
    const token = document.cookie.match(/panelarr_csrf=([^;]+)/)?.[1] ?? "";
    const answer = await fetch(`/api/v1/me/imports/${id}/items/1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify({ entry_id: "ent_1003" }),
    });
    if (!answer.ok) throw new Error(`resolve: ${answer.status}`);
  });
  await expect(question).toContainText("The import changed while you were looking");
  expect(await going()).toBe(before + 1);
  await question.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByTestId("import-state")).toHaveText("Imported", { timeout: 60_000 });
});

test("signing out with a pick that isn't saved asks first", async ({ page, isMobile }) => {
  const rows = await choosing(page);
  await page.getByRole("button", { name: "Apply import" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
  await expect(page.getByTestId("import-state")).toHaveText("Imported", { timeout: 60_000 });
  await rows.nth(0).getByRole("radio").first().check();

  const question = page.getByRole("alertdialog");
  const signOut = async () => {
    if (isMobile) {
      await page.getByRole("link", { name: "More" }).click();
      // Leaving the import asks as well.
      await question.getByRole("button", { name: "Leave" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
    } else {
      await page.getByRole("button", { name: /Admin$/ }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
    }
  };
  await signOut();
  await expect(question).toContainText("1 answer of your imports isn't saved");
  await noSidewaysScroll(page);
  // Contrast is measured on the dialog as it stays, not while it fades in over the dark backdrop.
  await question.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const results = await new AxeBuilder({ page })
    .include('[role="alertdialog"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("sign-out.png") });
  await question.getByRole("button", { name: "Stay signed in" }).click();
  await expect(question).toBeHidden();
  // The page takes clicks again after the menu and the question.
  if (isMobile) await page.getByRole("button", { name: "Sign out" }).click();
  else await signOut();
  await expect(question).toBeVisible();
  // Read it first, as a person does: a confirm pressed at once, where the press that asked was
  // (so on the small phone), is taken for the second of a double tap and refused.
  await pause(page);
  await question.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
});

test("an upload after the session ended leads to sign-in, and back here", async ({ page }) => {
  await page.goto("/settings?tab=import&mock=ready");
  await expect(page.getByLabel("List file")).toBeAttached();
  // Signed out elsewhere, or expired: the page doesn't know until it asks.
  await page.evaluate(async () => {
    const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
    await fetch("/api/v1/auth/logout", { method: "POST", headers: { "X-CSRF-Token": token } });
  });
  await page.getByLabel("List file").setInputFiles(listFile(3, "After sign-out"));

  await expect(page).toHaveURL(/\/login\?/);
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\?tab=import/);
  await expect(page.getByLabel("List file")).toBeAttached();
});
