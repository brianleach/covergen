```go
func TestFeeOfExactlyTwentyOneIsCapped(t *testing.T) {
	if got := Fee(7); got != 20 {
		t.Fatalf("Fee(7) = %d, want 20", got)
	}
}
```
