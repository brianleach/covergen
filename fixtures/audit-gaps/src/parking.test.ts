/**
 * Every line of parking.ts runs here, and two of its planted bugs still get
 * past this file. receipt.test.ts catches the free first hour. Nothing catches
 * the limit moving from 20 to 21: that takes a fee of exactly 21.
 */

import { describe, expect, it } from "vitest";
import { parkingFee } from "./parking.js";

describe("parkingFee", () => {
  it("charges by the hour", () => {
    expect(parkingFee(2)).toBe(6);
  });

  it("stops at the daily limit", () => {
    expect(parkingFee(10)).toBe(20);
  });
});
