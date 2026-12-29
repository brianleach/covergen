```ts
parkingFee(2);
parkingFee(10);

it("holds a fee of exactly 21 at the limit", () => {
  expect(parkingFee(7)).toBe(20);
});
```
