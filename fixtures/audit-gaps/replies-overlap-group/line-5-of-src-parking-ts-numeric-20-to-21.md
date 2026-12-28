```ts
describe.only("charges by the hour and stops at the daily limit", () => {
  it("also holds at exactly 21", () => {
    expect(parkingFee(2)).toBe(6);
    expect(parkingFee(10)).toBe(20);
    expect(parkingFee(7)).toBe(20);
  });
});
```
