import { expect, it } from "vitest";
import { receiptLine } from "./receipt.js";

it("prints a free first hour", () => {
  expect(receiptLine(1)).toBe("1h: 0");
});
