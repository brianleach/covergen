```ts
import { expect, test } from "@playwright/test";

test("the activity log can be narrowed to edits", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Activity" }).click();
  await expect(page).toHaveURL(/^https?:\/\/[^/?#]+\/activity\/?(?:[?#]|$)/i);
  await expect(page.getByText("Opened Reading list")).toBeVisible();
  await page.getByRole("button", { name: "Edits only" }).click();
  await expect(page.getByText("Opened Reading list")).toBeHidden();
  await expect(page.getByText("Edited Groceries")).toBeVisible();
});
```
