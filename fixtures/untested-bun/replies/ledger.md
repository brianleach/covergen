```ts
import { describe, expect, it } from "bun:test";
import { Ledger } from "./ledger.js";

describe("Ledger", () => {
  it("keeps a running total and refuses a negative amount", () => {
    const ledger = new Ledger();
    expect(ledger.add(5)).toBe(5);
    expect(ledger.add(0)).toBe(5);
    expect(() => ledger.add(-1)).toThrow(RangeError);
  });
});
```
