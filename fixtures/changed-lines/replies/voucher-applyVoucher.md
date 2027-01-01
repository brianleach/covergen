```ts
import { describe, expect, it } from "vitest";
import { applyVoucher } from "./voucher.js";

describe("applyVoucher", () => {
  it("takes 5 off a fee of 10", () => {
    expect(applyVoucher(10)).toBe(5);
  });

  it("leaves a smaller fee alone", () => {
    expect(applyVoucher(9)).toBe(9);
  });
});
```
