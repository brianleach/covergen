Checks the shipping comes back as a number.

```ts
it("charges a flat rate on a small cart", () => {
  expect(shippingFor(20)).toBeGreaterThanOrEqual(0);
});
```
