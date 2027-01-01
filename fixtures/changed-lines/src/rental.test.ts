import { describe, expect, it } from "vitest";
import { rentalFee, rentalLabel } from "./rental.js";

describe("rentalFee", () => {
  it("charges by the hour", () => {
    expect(rentalFee(2)).toBe(6);
  });
});

describe("rentalLabel", () => {
  it("counts the hours", () => {
    expect(rentalLabel(3)).toBe("3 hours");
  });
});
