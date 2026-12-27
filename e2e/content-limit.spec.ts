// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test } from "@playwright/test";

const sideways = () => document.documentElement.scrollWidth - window.innerWidth;

test("an admin limits what the instance shows", async ({ page }) => {
  await page.goto("/admin/metadata?mock=ready");
  const select = page.getByRole("combobox", { name: "Show up to" });
  await select.selectOption("suggestive");
  await page.getByRole("checkbox", { name: "Hide works without a rating" }).click();
  const save = page.getByRole("button", { name: "Save" }).filter({ visible: true }).last();
  await save.press("Enter");
  await expect(page.getByText("Nothing above suggestive, and nothing without a rating, is shown now.")).toBeVisible();
  await expect(save).toBeFocused();
  await expect(select).toHaveValue("suggestive");
  expect(await page.evaluate(sideways)).toBeLessThanOrEqual(0);
});
