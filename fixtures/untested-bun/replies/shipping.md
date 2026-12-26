```ts
import { describe, expect, it } from "bun:test";
import { quote } from "./shipping.js";

describe("quote", () => {
  it("doubles the base for a parcel over two kilos", () => {
    expect(quote({ grams: 2001 }, "near")).toBe(800);
  });

  it("adds the express fee on a far parcel", () => {
    expect(quote({ grams: 500, express: true }, "far")).toBe(1000);
  });

  it("adds the far surcharge before the rate", () => {
    expect(quote({ grams: 500 }, "far")).toBe(715);
    expect(quote({ grams: 500, express: true }, "near")).toBe(440);
  });
});
```
