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

/** A series with two sources attached; its first two chapters, and each one's chosen and other copy. */
async function setUp(page: Page, mode: "single" | "webtoon") {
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
  const { chapters } = await call<{ chapters: { id: string; variants: number }[] }>(
    page,
    `/works/${workId}/chapters?order=asc`,
  );
  const two = await Promise.all(
    chapters
      .filter((c) => c.variants > 1)
      .slice(0, 2)
      .map(async (c) => {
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
    [first.chosen.source_id]: 8,
    [first.other.source_id]: 16,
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
