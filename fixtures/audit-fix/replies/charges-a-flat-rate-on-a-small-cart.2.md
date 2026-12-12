Checks the flat rate stays small.

```ts
it("charges a flat rate on a small cart", () => {
  expect(shippingFor(20)).toBeLessThan(10);
});
```
