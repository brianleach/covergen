/**
 * One spec file with one case of each shape `covergen audit` acts on for bun.
 * The comments say what the audit is expected to report; src/fixtures.test.ts
 * is what proves it. Keep the case names stable: later demos reuse them.
 */

import { describe, expect, it } from "bun:test";
import { addFee, bandFor } from "./fees.js";

describe("fees", () => {
  // keeps: calls the code and checks what came back.
  it("adds the fee and rounds", () => {
    expect(addFee(200, 0.05)).toBe(210);
  });

  // weak_static: runs bandFor, which nothing else reaches, then asserts only
  // that something came back. That catches a bug that returns nothing and no
  // other, so the case is weak but not removable: a rewrite candidate.
  it("bands a large amount", () => {
    expect(bandFor(900)).toBeDefined();
  });

  // redundant: same lines as the kept case, and it asserts on an input, so no
  // planted bug in addFee can make it fail.
  it("leaves the amount alone", () => {
    const amount = 200;
    addFee(amount, 0.05);
    expect(amount).toBe(200);
  });
});
