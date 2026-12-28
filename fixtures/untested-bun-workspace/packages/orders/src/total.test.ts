import { describe, expect, it } from "bun:test";
import { orderTotal } from "./total.js";

describe("orderTotal", () => {
  it("takes the bulk discount off before adding tax", () => {
    expect(orderTotal(1000, 10)).toBe(1080);
  });
});
