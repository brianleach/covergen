/** The branch imported weekendFee here and then wrote no test for it. */

import { describe, expect, it } from "vitest";
import { rentalFee, rentalLabel, weekendFee } from "./rental.js";

describe("rentalFee", () => {
  it("charges by the hour", () => {
    expect(rentalFee(2)).toBe(6);
  });

  it("stops at the daily limit", () => {
    expect(rentalFee(10)).toBe(20);
  });
});

describe("rentalLabel", () => {
  it("counts the hours", () => {
    expect(rentalLabel(3)).toBe("3 hours");
  });
});
