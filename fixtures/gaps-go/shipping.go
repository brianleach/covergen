package shipping

// Fee is nothing for the first kilo, then 3 a kilo, and never more than 20.
func Fee(kilos int) int {
	if kilos <= 1 {
		return 0
	}
	fee := kilos * 3
	if fee > 20 {
		return 20
	}
	return fee
}
