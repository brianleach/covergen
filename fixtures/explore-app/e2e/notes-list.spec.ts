import { expect, test } from "@playwright/test";

test("the notes list shows every note", async ({ page }) => {
  await page.goto("/notes");
  await expect(page.getByRole("button", { name: "Account" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Groceries" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Reading list" })).toBeVisible();
  await page.getByRole("link", { name: "Home" }).click();
  await expect(page).toHaveURL(/\/$/);
});
