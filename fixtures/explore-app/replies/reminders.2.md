```ts
import { expect, test } from "@playwright/test";

test("past reminders can show their dates", async ({ page }) => {
  await page.goto("/reminders");
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("on 3 March")).toBeHidden();
  await page.getByRole("button", { name: "Show dates" }).click();
  await expect(page.getByText("on 3 March")).toBeVisible();
});
```
