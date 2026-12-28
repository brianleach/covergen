```ts
describe.only("parkingFee at the limit", () => {
  it("stops a fee of exactly 21 at the daily limit", () => {
    expect(parkingFee(7)).toBe(20);
  });
});
```
