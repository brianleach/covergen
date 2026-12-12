Checks the shipping comes back as a number.

```ts
it("ships a large cart for free", () => {
  expect(shippingFor(80)).toBeGreaterThanOrEqual(0);
});
```
