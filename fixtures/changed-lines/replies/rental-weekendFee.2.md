```ts
describe("weekendFee", () => {
  it("adds 5 to a long weekend rental", () => {
    expect(weekendFee(5)).toBe(20);
  });

  it("adds nothing to a short weekend rental", () => {
    expect(weekendFee(4)).toBe(12);
  });
});
```
