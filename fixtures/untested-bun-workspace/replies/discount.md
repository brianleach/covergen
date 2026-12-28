```ts
import { describe, expect, it } from "bun:test";
import { discountFor } from "./discount.js";

describe("discountFor", () => {
  it("takes a tenth off from ten items up", () => {
    expect(discountFor(1000, 10)).toBe(100);
    expect(discountFor(1000, 25)).toBe(100);
  });

  it("takes nothing off below ten items", () => {
    expect(discountFor(1000, 9)).toBe(0);
  });
});
```
