```ts
import { expect, test } from "@playwright/test";

test("the profile saves an email", async ({ page }) => {
  await page.goto("/settings/profile");
  await page.getByRole("textbox", { name: "Email" }).fill("someone@example.com");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved");
});
```
