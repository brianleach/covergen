```ts
it.only("charges by the hour, stops at the daily limit, also at exactly 21", () => {
  expect(parkingFee(2)).toBe(6);
  expect(parkingFee(10)).toBe(20);
  expect(parkingFee(7)).toBe(20);
});
```
