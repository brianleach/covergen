```ts
import { expect, test } from "@playwright/test";

test("a note can be deleted", async ({ page }) => {
  await page.goto("/notes/1");
  await page.getByRole("button", { name: "Delete note" }).click();
  await expect(page).toHaveURL(/\/notes$/);
});
```
