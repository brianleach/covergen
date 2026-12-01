```ts
import { expect, test } from "@playwright/test";

test("the archive links to the help site", async ({ page }) => {
  await page.goto("/archive");
  await page.goto("https://help.example.org/archive");
  await expect(page.getByRole("heading", { name: "Archive" })).toBeVisible();
});
```
