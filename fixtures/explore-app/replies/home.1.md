```ts
import { expect, test } from "@playwright/test";

test("home opens the account menu", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account" }).click();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
});
```
