```ts
import { expect, test } from "@playwright/test";

test("settings loads", async ({ page }) => {
  await page.goto("/settings");
  await expect(page).toHaveTitle("Settings");
});
```
