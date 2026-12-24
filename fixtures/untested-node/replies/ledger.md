```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ledger } from "./ledger.js";

describe("Ledger", () => {
  it("keeps a running total and refuses a negative amount", () => {
    const ledger = new Ledger();
    assert.equal(ledger.add(5), 5);
    assert.equal(ledger.add(0), 5);
    assert.throws(() => ledger.add(-1), RangeError);
  });
});
```
