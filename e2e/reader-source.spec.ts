// SPDX-License-Identifier: GPL-3.0-or-later

// Which source a chapter is read from changes: the reader shows the new one without a reload, also
// while open. The mock names the source on each page image and gives each source a page count.
import { expect, type Page, test } from "@playwright/test";

interface Copy {
  id: string;
  source_id: string;
  source_name: string;
}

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

type Mode = "single" | "double" | "vertical" | "webtoon" | "horizontal";

/**
 * A series with two sources attached; two of its chapters (the first two, or the last two), and each
 * one's chosen and other copy. `pages` are the chosen copy's and the other's.
 */
async function setUp(page: Page, mode: Mode, { pages = [8, 16], last = false } = {}) {
  await page.goto("/catalog/ent_1000");
  await page.getByRole("button", { name: "Add to library" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/works\/[^/?]+\?tab=sources$/);
  const workId = new URL(page.url()).pathname.split("/").pop() as string;
  // The first match is made by itself; the other source, which starts out failing, is attached here.
  await expect(page.getByText("Attached on 1 of 2 sources.")).toBeVisible({ timeout: 15_000 });
  const { sources } = await call<{ sources: { attached?: { key: string } }[] }>(page, `/works/${workId}`);
  const key = sources.find((s) => s.attached)?.attached?.key;
  await call(page, `/works/${workId}/series`, "POST", { source_id: "example:1002", key });
  await expect(page.getByText("Attached on 2 of 2 sources.")).toBeVisible();
  await call(page, "/me/reader-settings/global", "PUT", { mode, transition: "none" });
  if (last) await page.evaluate(() => sessionStorage.setItem("panelarr-mock-same-lists", "1"));
  const { chapters } = await call<{ chapters: { id: string; variants: number }[] }>(
    page,
    `/works/${workId}/chapters?order=asc`,
  );
  const both = chapters.filter((c) => c.variants > 1);
  if (last && both.at(-1)?.id !== chapters.at(-1)?.id) throw new Error("the last chapter needs two copies");
  const two = await Promise.all(
    (last ? both.slice(-2).reverse() : both.slice(0, 2)).map(async (c) => {
      const detail = await call<{ chapter: { chosen: Copy }; variants: Copy[] }>(
        page,
        `/works/${workId}/chapters/${c.id}`,
      );
      const chosen = detail.chapter.chosen;
      const other = detail.variants.find((v) => v.source_id !== chosen.source_id) as Copy;
      return { id: c.id, chosen, other };
    }),
  );
  const [first, second] = two;
  if (!first || !second) throw new Error("need two chapters with two copies");
  await page.evaluate((counts) => sessionStorage.setItem("panelarr-mock-source-pages", JSON.stringify(counts)), {
    [first.chosen.source_id]: pages[0],
    [first.other.source_id]: pages[1],
  });
  const pin = (chapter: { id: string }, copy: Copy | null) =>
    call(page, `/works/${workId}/chapters/${chapter.id}/pin`, "PUT", { variant_id: copy?.id ?? null });
  return { first, second, pin };
}

/** The source named on a page image that is on screen and has loaded. */
async function sourceOn(page: Page, chapterId: string, index: number): Promise<string> {
  const image = page.locator(`img[src*="/chapters/${chapterId}/pages/${index}?"]`);
  await expect(image).toBeVisible();
  return image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    return (await (await fetch(img.src)).text()).replace(/^[\s\S]*<text[^>]*>|<\/text>[\s\S]*$/g, "");
  });
}

test("a pinned copy is what the reader opens, after it already showed the other", async ({ page }) => {
  const { first } = await setUp(page, "single");
  // All within the app: a reload would forget everything by itself.
  await page.getByRole("tab", { name: "Chapters" }).click();
  const row = page
    .getByRole("list", { name: "Chapters" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /copies of/ }) })
    .first();
  await row.getByRole("link").click();
  await expect(page).toHaveURL(/\/read\//);
  const chapterId = new URL(page.url()).pathname.split("/").pop() as string;
  const before = await sourceOn(page, chapterId, 0);
  await page.goBack();
  await row.getByRole("button", { name: /copies of/ }).click();
  await page.getByRole("button", { name: "Use this copy" }).click();
  await expect(page.getByText("Chosen by hand")).toBeVisible();
  await row.getByRole("link").click();
  const other = before.includes(first.chosen.source_name) ? first.other.source_name : first.chosen.source_name;
  await expect.poll(() => sourceOn(page, chapterId, 0)).toContain(other);
});

test("an open reader changes to the pinned copy at the same place", async ({ page }) => {
  const { first, pin } = await setUp(page, "single");
  await page.goto(`/read/${first.id}?page=4`);
  await expect.poll(() => sourceOn(page, first.id, 4)).toContain(first.chosen.source_name);
  await pin(first, first.other);
  // Halfway through eight pages is halfway through sixteen.
  await expect(page.getByText("Page 9 of 16")).toBeAttached();
  await expect.poll(() => sourceOn(page, first.id, 8)).toContain(first.other.source_name);
  await pin(first, null);
  await expect(page.getByText("Page 5 of 8")).toBeAttached();
  await expect.poll(() => sourceOn(page, first.id, 4)).toContain(first.chosen.source_name);
});

test("an open long strip changes too, for the chapter read and the one loaded below", async ({ page }) => {
  const { first, second, pin } = await setUp(page, "webtoon");
  await page.goto(`/read/${first.id}?page=4`);
  await expect.poll(() => sourceOn(page, first.id, 4)).toContain(first.chosen.source_name);
  await pin(first, first.other);
  await expect(page.getByText("Page 9 of 16")).toBeAttached();
  await expect.poll(() => sourceOn(page, first.id, 8)).toContain(first.other.source_name);

  // Near the end the next chapter is loaded below; its copy changes while it waits there.
  await page.keyboard.press("End");
  await expect(page.getByText("Page 16 of 16")).toBeAttached();
  await expect.poll(() => sourceOn(page, second.id, 0)).toContain(second.chosen.source_name);
  await pin(second, second.other);
  await expect.poll(() => sourceOn(page, second.id, 0)).toContain(second.other.source_name);
  await expect(page.getByText(/^Page 1[56] of 16$/)).toBeAttached();
});

interface Save {
  chapter: string;
  page: number;
  pages: number;
}

/** What is sent to the server as the user's progress, as it's sent. */
function recordSaves(page: Page): Save[] {
  const saves: Save[] = [];
  page.context().on("request", (request) => {
    const chapter = /\/chapters\/([^/]+)\/progress$/.exec(new URL(request.url()).pathname)?.[1];
    if (chapter && request.method() === "PUT") saves.push({ chapter, ...request.postDataJSON() });
  });
  return saves;
}

/** Past the time a save waits before it's sent, with the strip and its images settled. */
const settle = (page: Page) => page.waitForTimeout(2_500);

/** Scrolls a long strip to its very end, as the reader's finger or wheel would. */
async function toStripEnd(page: Page) {
  const strip = page.getByTestId("strip-viewer");
  await expect(async () => {
    await strip.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
      element.scrollTop = element.scrollHeight;
    });
    await expect(page.getByText("End of the chapter").first()).toBeAttached({ timeout: 500 });
  }).toPass();
}

const atStripEnd = (page: Page) =>
  page.getByTestId("strip-viewer").evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);

const MODES: Mode[] = ["single", "double", "vertical", "webtoon", "horizontal"];
const isStrip = (mode: Mode) => mode === "vertical" || mode === "webtoon";

for (const mode of MODES) {
  test.describe(`a copy swapped in the reader saves nothing by itself (${mode})`, () => {
    for (const { from, to, at, shows } of [
      { from: 16, to: 8, at: 14, shows: "Page 8 of 8" },
      { from: 12, to: 1, at: 5, shows: "Page 1 of 1" },
      { from: 8, to: 16, at: 4, shows: "Page 9 of 16" },
    ]) {
      test(`${from} to ${to} pages at page ${at + 1}`, async ({ page }) => {
        const saves = recordSaves(page);
        const { first, pin } = await setUp(page, mode, { pages: [from, to] });
        await page.goto(`/read/${first.id}?page=${at}`);
        await expect.poll(() => sourceOn(page, first.id, at)).toContain(first.chosen.source_name);
        await settle(page);
        saves.length = 0;
        await pin(first, first.other);
        await expect(page.getByText(shows)).toBeAttached();
        await settle(page);
        expect(saves).toEqual([]);
        if (to === 1) return;
        // The reader's own move afterwards is saved, in the new copy's pages.
        await expect(async () => {
          await page.keyboard.press("PageUp");
          await expect.poll(() => saves.at(-1)?.pages, { timeout: 3_000 }).toBe(to);
        }).toPass({ timeout: 20_000 });
      });
    }

    for (const [from, to] of [
      [8, 16],
      [16, 8],
    ] as const) {
      test(`at the end of the last chapter, ${from} to ${to} pages`, async ({ page }) => {
        const saves = recordSaves(page);
        const { first, pin } = await setUp(page, mode, { pages: [from, to], last: true });
        await page.goto(`/read/${first.id}?page=last`);
        await expect.poll(() => sourceOn(page, first.id, from - 1)).toContain(first.chosen.source_name);
        const sideways = page.getByTestId("horizontal-viewer");
        const short = () =>
          sideways.evaluate((e) => Math.round(e.scrollWidth - Math.abs(e.scrollLeft) - e.clientWidth));
        if (isStrip(mode)) await toStripEnd(page);
        else if (mode === "horizontal") {
          await expect(async () => {
            await page.keyboard.press("PageDown");
            await expect.poll(short, { timeout: 1_000 }).toBeLessThan(2);
          }).toPass();
        } else {
          await expect(async () => {
            await page.keyboard.press("PageDown");
            await expect(page.getByText("End of the chapter").first()).toBeAttached({ timeout: 1_000 });
          }).toPass();
        }
        await settle(page);
        saves.length = 0;
        await pin(first, first.other);
        await expect.poll(() => sourceOn(page, first.id, to - 1)).toContain(first.other.source_name);
        await settle(page);
        // Still at the end: the strip's and the sideways viewer's is scrolled to, not only reported.
        if (isStrip(mode)) await expect.poll(() => atStripEnd(page)).toBeLessThan(4);
        if (mode === "horizontal") await expect.poll(short).toBeLessThan(2);
        else await expect(page.getByText("End of the chapter").first()).toBeAttached();
        expect(saves).toEqual([]);
      });
    }

    test("in the middle of a move and of a page load", async ({ page }) => {
      const saves = recordSaves(page);
      const { first, pin } = await setUp(page, mode, { pages: [16, 8] });
      await call(page, "/me/reader-settings/global", "PUT", { mode, transition: "slide" });
      await page.goto(`/read/${first.id}?page=12`);
      await expect.poll(() => sourceOn(page, first.id, 12)).toContain(first.chosen.source_name);
      await settle(page);
      // The next pages don't arrive, and the reader is still moving when the copy changes.
      await page.evaluate(() => sessionStorage.setItem("panelarr-mock-held-page", "6"));
      await page.keyboard.press("PageDown");
      await pin(first, first.other);
      await expect(page.getByText(/of 8$/).first()).toBeAttached();
      await page.evaluate(() => sessionStorage.removeItem("panelarr-mock-held-page"));
      await settle(page);
      // What the reader had already turned to in the old copy may still be sent; nothing of the new one.
      expect(saves.filter((save) => save.pages === 8)).toEqual([]);
    });
  });
}

// The copy changed while the reader was closed: it opens at the saved place scaled to the new one.
for (const mode of MODES) {
  test.describe(`opening a shorter copy saves nothing by itself (${mode})`, () => {
    for (const { from, to, at, shows } of [
      { from: 16, to: 8, at: 14, shows: "Page 8 of 8" },
      { from: 12, to: 1, at: 6, shows: "Page 1 of 1" },
    ]) {
      test(`${from} to ${to} pages, left at page ${at + 1}`, async ({ page }) => {
        const saves = recordSaves(page);
        const { first, pin } = await setUp(page, mode, { pages: [from, to] });
        await call(page, `/chapters/${first.id}/progress`, "PUT", { page: at, pages: from });
        await pin(first, first.other);
        saves.length = 0;
        await page.goto(`/read/${first.id}`);
        await expect(page.getByText(shows)).toBeAttached();
        await expect.poll(() => sourceOn(page, first.id, to - 1 === 0 ? 0 : to - 1)).toContain(first.other.source_name);
        await settle(page);
        // Leaving flushes whatever waits to be sent.
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(page).not.toHaveURL(/\/read\//);
        await settle(page);
        expect(saves).toEqual([]);
      });
    }

    // A person who does read to the end has read it.
    test("reading on to the end marks it read", async ({ page }) => {
      const saves = recordSaves(page);
      const { first, pin } = await setUp(page, mode, { pages: [16, 8] });
      await call(page, `/chapters/${first.id}/progress`, "PUT", { page: 10, pages: 16 });
      await pin(first, first.other);
      saves.length = 0;
      await page.goto(`/read/${first.id}`);
      await expect.poll(() => sourceOn(page, first.id, 5)).toContain(first.other.source_name);
      await settle(page);
      expect(saves).toEqual([]);
      await expect(async () => {
        await page.keyboard.press("PageDown");
        await expect.poll(() => saves.at(-1), { timeout: 3_000 }).toMatchObject({ page: 7, pages: 8 });
      }).toPass({ timeout: 30_000 });
    });
  });
}

// The strip is built again for the new copy: what had the keyboard keeps it.
for (const mode of ["vertical", "webtoon"] as const) {
  test(`arrow keys still scroll after a change of copy (${mode})`, async ({ page }) => {
    const { first, pin } = await setUp(page, mode);
    await page.goto(`/read/${first.id}?page=2`);
    await expect.poll(() => sourceOn(page, first.id, 2)).toContain(first.chosen.source_name);
    const strip = page.getByTestId("strip-viewer");
    await strip.focus();
    await pin(first, first.other);
    await expect(page.getByText("Page 5 of 16")).toBeAttached();
    await expect.poll(() => sourceOn(page, first.id, 4)).toContain(first.other.source_name);
    await expect(strip).toBeFocused();
    const before = await strip.evaluate((e) => e.scrollTop);
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => strip.evaluate((e) => e.scrollTop)).toBeGreaterThan(before);
  });
}

test("a copy opened by name stays when the strip reads on", async ({ page }) => {
  const { first, second } = await setUp(page, "webtoon");
  await page.goto(`/read/${first.id}?variant=${first.other.id}`);
  await expect.poll(() => sourceOn(page, first.id, 0)).toContain(first.other.source_name);
  await page.keyboard.press("End");
  await expect(page.getByText("Page 16 of 16")).toBeAttached();
  await expect.poll(() => sourceOn(page, second.id, 0)).toContain(second.chosen.source_name);
  // Reading on into the next chapter: it becomes the current one.
  const readTo = (chapter: { id: string }, key: "PageDown" | "PageUp") =>
    expect(async () => {
      await page.keyboard.press(key);
      await expect(page).toHaveURL(new RegExp(`/read/${chapter.id}`), { timeout: 500 });
    }).toPass({ timeout: 30_000 });
  await readTo(second, "PageDown");
  await settle(page);
  // Back up into the first one, still in the copy it was opened in.
  await readTo(first, "PageUp");
  await expect.poll(() => sourceOn(page, first.id, 15)).toContain(first.other.source_name);
});

test("the priority field keeps the keyboard after Enter", async ({ page }) => {
  await setUp(page, "single");
  const field = page.getByRole("spinbutton", { name: "Priority" }).first();
  await field.fill("7");
  await field.press("Enter");
  await expect(field).toHaveValue("7");
  await page.waitForTimeout(1_000);
  await expect(field).toBeFocused();
});
