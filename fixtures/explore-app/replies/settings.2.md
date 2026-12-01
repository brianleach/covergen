```ts
import { expect, test } from "@playwright/test";

test("settings links to the profile", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "Profile" }).click();
  await expect(page).toHaveURL(/\/settings\/profile$/);
  await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
});
```
