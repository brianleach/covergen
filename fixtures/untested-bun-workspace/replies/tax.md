```ts
import { describe, expect, it } from "bun:test";
import { taxFor } from "./tax.js";

describe("taxFor", () => {
  it("charges nothing on an empty or negative amount", () => {
    expect(taxFor(0, "home")).toBe(0);
    expect(taxFor(-500, "home")).toBe(0);
  });

  it("charges a fifth at home and nothing abroad", () => {
    expect(taxFor(5, "home")).toBe(1);
    expect(taxFor(1000, "home")).toBe(200);
    expect(taxFor(1000, "abroad")).toBe(0);
  });
});
```
