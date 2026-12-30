package shipping

import "testing"

// Every line of shipping.go runs here, and one planted bug still gets past:
// the ceiling moving from 20 to 21, which takes a fee of exactly 21 to see.

func TestFeeFirstKiloFree(t *testing.T) {
	if got := Fee(1); got != 0 {
		t.Fatalf("Fee(1) = %d, want 0", got)
	}
}

func TestFeeByTheKilo(t *testing.T) {
	if got := Fee(2); got != 6 {
		t.Fatalf("Fee(2) = %d, want 6", got)
	}
}

func TestFeeCeiling(t *testing.T) {
	if got := Fee(10); got != 20 {
		t.Fatalf("Fee(10) = %d, want 20", got)
	}
}
