```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { quote } from "./shipping.js";

describe("quote", () => {
  it("doubles the base for a parcel over two kilos", () => {
    assert.equal(quote({ grams: 2001 }, "near"), 800);
  });

  it("adds the express fee on a far parcel", () => {
    assert.equal(quote({ grams: 500, express: true }, "far"), 1000);
  });

  it("adds the far surcharge before the rate", () => {
    assert.equal(quote({ grams: 500 }, "far"), 715);
    assert.equal(quote({ grams: 500, express: true }, "near"), 440);
  });
});
```
