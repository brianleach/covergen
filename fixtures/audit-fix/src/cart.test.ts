/**
 * One spec file with one case of each shape `covergen audit --fix` acts on. The
 * comments say what the fix run is expected to do with each case, and
 * src/audit-fix-demo.test.ts and `npm run demo:audit-fix` are what prove it.
 */

import { describe, expect, it } from "vitest";
import { discountFor, shippingFor, subtotal } from "./cart.js";

describe("cart", () => {
  // keeps: calls the code and checks what came back. Left untouched.
  it("adds up the line items", () => {
    expect(subtotal([{ price: 20, qty: 2 }, { price: 5, qty: 1 }])).toBe(45);
  });

  // redundant: runs the same lines as the case above and asserts on its own
  // input, so no planted bug in subtotal can fail it. Removed by the proof.
  it("keeps the items it was given", () => {
    const items = [{ price: 20, qty: 2 }];
    subtotal(items);
    expect(items.length).toBe(1);
  });

  // weak, the only case reaching the discount: asserts a literal against
  // itself. Rewritten on the first round.
  it("discounts a large cart", () => {
    discountFor(150);
    expect(true).toBe(true);
  });

  // weak, the only case reaching free shipping: only checks that a value came
  // back. The first rewrite still lets a planted bug through, the second
  // catches it.
  it("ships a large cart for free", () => {
    expect(shippingFor(80)).toBeDefined();
  });

  // weak, the only case reaching the flat rate: asserts nothing. Every canned
  // rewrite lets the planted bugs through, so it is frozen and left as it is.
  it("charges a flat rate on a small cart", () => {
    shippingFor(20);
  });
});
