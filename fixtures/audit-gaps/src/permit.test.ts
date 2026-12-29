/**
 * The one line of permit.ts that does anything runs here, and one planted bug
 * still gets past: nothing asks about day 31, so the limit can move from 30 to
 * 31 unseen.
 */

import { expect, it } from "vitest";
import { permitExpired } from "./permit.js";

it("expires a permit after six weeks", () => {
  expect(permitExpired(42)).toBe(true);
});

it("keeps a permit in its first week", () => {
  expect(permitExpired(7)).toBe(false);
});
