Asserts the band on both sides of the threshold.

```ts
it("bands a large amount", () => {
  expect(bandFor(900)).toBe("large");
  expect(bandFor(500)).toBe("small");
});
```
