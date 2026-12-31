// SPDX-License-Identifier: GPL-3.0-or-later

// Ordering a work's sources: by dragging with a mouse or a finger, by keyboard, and from a pinned
// copy; and the note when a downloaded file is read instead of the pinned one.
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";

/** Calls the API as the app does; the mock answers, and announces changes to this tab. */
async function call<T>(page: Page, path: string, method = "GET", body?: unknown): Promise<T> {
  return page.evaluate(
    async ([path, method, body]) => {
      const token = /panelarr_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "";
      const answer = await fetch(`/api/v1${path}`, {
        method: method as string,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        ...(body ? { body: body as string } : {}),
      });
      if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
      return answer.status === 204 ? undefined : await answer.json();
    },
    [path, method, body ? JSON.stringify(body) : undefined],
  ) as Promise<T>;
}

/** A series with two sources attached; its address and its first chapter. */
async function setUp(page: Page) {
  await page.goto("/catalog/ent_1000");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  const workId = new URL(page.url()).pathname.split("/").pop() as string;
  await expect(page.getByText("Attached on 1 of 2 sources.")).toBeVisible({ timeout: 15_000 });
  const { sources } = await call<{ sources: { attached?: { key: string } }[] }>(page, `/works/${workId}`);
  const key = sources.find((s) => s.attached)?.attached?.key;
  await call(page, `/works/${workId}/series`, "POST", { source_id: "example:1002", key });
  await expect(page.getByText("Attached on 2 of 2 sources.")).toBeVisible();
  const { chapters } = await call<{ chapters: { id: string; variants: number }[] }>(
    page,
    `/works/${workId}/chapters?order=asc`,
  );
  const chapter = chapters.find((c) => c.variants > 1);
  if (!chapter) throw new Error("need a chapter with two copies");
  return { workId, chapter };
}

const rows = (page: Page) => page.getByRole("list", { name: "Source order" }).getByRole("listitem");
const names = (page: Page) => rows(page).locator("p").allInnerTexts();

/** Drags the second row's handle above the first, as the project's pointer does. */
async function dragUp(page: Page, touch: boolean, handle: Locator, target: Locator) {
  // Clear of the phone's bottom bar, with both rows on screen.
  await handle.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const from = await handle.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("not on screen");
  const x = from.x + from.width / 2;
  const [start, end] = [from.y + from.height / 2, to.y + 2];
  const steps = Array.from({ length: 8 }, (_, i) => start + ((end - start) * (i + 1)) / 8);
  if (touch) {
    // Real touches, so that the page would scroll if the handle let it.
    const session = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
      session.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x, y }] });
    await send("touchStart", start);
    for (const y of steps) await send("touchMove", y);
    await send("touchEnd");
    return;
  }
  await page.mouse.move(x, start);
  await page.mouse.down();
  for (const y of steps) await page.mouse.move(x, y);
  await page.mouse.up();
}

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth) as Promise<number>;

async function accessible(page: Page) {
  // Toasts fade in: axe would measure their colours half way.
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .include("main")
    .analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

test("the sources are ordered by dragging and by keyboard, with undo", async ({ page, hasTouch }) => {
  await setUp(page);
  await expect(rows(page)).toHaveCount(2);
  const before = await names(page);
  const after = [...before].reverse();

  await dragUp(page, hasTouch, rows(page).nth(1).locator("[data-drag-handle]"), rows(page).nth(0));
  await expect(page.getByText(/is now 1 of 2\. Saved\./)).toBeVisible();
  expect(await names(page)).toEqual(after);
  // It's the server's order, not only this page's.
  await page.reload();
  await expect.poll(() => names(page)).toEqual(after);

  const down = rows(page).nth(0).getByRole("button", { name: /down$/ });
  await down.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => names(page)).toEqual(before);
  await expect(rows(page).nth(1).getByRole("button", { name: /down$/ })).toBeFocused();
  const undo = page.getByRole("button", { name: "Undo" });
  await undo.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("The order is as it was before.")).toBeVisible();
  expect(await names(page)).toEqual(after);

  expect(await overflow(page)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await accessible(page);
});

test("a pinned copy offers its source first, and says when the download is read instead", async ({ page }) => {
  const { workId, chapter } = await setUp(page);
  await call(page, `/works/${workId}/downloads`, "POST", { chapter_ids: [chapter.id] });
  await expect
    .poll(
      async () =>
        (await call<{ chapter: { downloaded: boolean } }>(page, `/works/${workId}/chapters/${chapter.id}`)).chapter
          .downloaded,
      { timeout: 30_000 },
    )
    .toBe(true);
  // Oldest first: the first chapter with copies is the one downloaded.
  await page.goto(`/works/${workId}?order=asc`);
  await page
    .getByRole("button", { name: /copies of/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Use this copy" }).click();
  const offer = page.getByRole("button", { name: "Use this source first for the whole work" });
  await expect(offer).toBeVisible();
  const note = page.getByText(/downloaded file \(.+\) is still shown/);
  await expect(note).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await accessible(page);
  await offer.click();
  await expect(page.getByText(/is now first for this work\. Saved\./)).toBeVisible();
  await expect(offer).toHaveCount(0);

  await page
    .getByRole("link", { name: /· Chapter 1$/ })
    .first()
    .click();
  await expect(note).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await page.getByRole("button", { name: "Delete the download" }).click();
  await expect(note).toHaveCount(0);
});
