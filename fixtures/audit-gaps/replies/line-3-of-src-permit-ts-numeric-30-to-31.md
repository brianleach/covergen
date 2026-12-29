```ts
it("expires a permit after two months", () => {
  expect(permitExpired(60)).toBe(true);
});
```
