```ts
import { expect, test } from "@playwright/test";

test("the activity log can be narrowed to edits", async ({ page }) => {
  await page.goto("/activity");
  await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
  await page.getByRole("button", { name: "Edits only" }).click();
  await expect(page.getByText("Opened Reading list")).toBeHidden();
});
```
