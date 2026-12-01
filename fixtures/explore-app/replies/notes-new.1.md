```ts
import { expect, test } from "@playwright/test";

test("a new note shows up in the list", async ({ page }) => {
  const title = `Note ${Date.now()}`;
  await page.goto("/notes/new");
  await page.getByRole("textbox", { name: "Title" }).fill(title);
  await page.getByRole("textbox", { name: "Body" }).fill("Written by the demo.");
  await page.getByRole("button", { name: "Create note" }).click();
  await expect(page).toHaveURL(/\/notes$/);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
});
```
