Asserts the discount on both sides of the threshold.

```ts
it("discounts a large cart", () => {
  expect(discountFor(150)).toBe(10);
  expect(discountFor(100)).toBe(10);
});
```
