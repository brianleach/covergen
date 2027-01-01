/** Nothing asks about day 31, so the limit can move from 30 to 31 unseen. That was so before the branch. */

import { expect, it } from "vitest";
import { depositKept } from "./deposit.js";

it("keeps the deposit after six weeks", () => {
  expect(depositKept(42)).toBe(true);
});

it("gives the deposit back in the first week", () => {
  expect(depositKept(7)).toBe(false);
});
