Asserts the band on both sides of the threshold.

```python
def test_bands_large_amount():
    assert band_for(501) == "large"
    assert band_for(500) == "small"
```
