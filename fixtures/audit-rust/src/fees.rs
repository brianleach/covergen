//! Reached by the integration tests in tests/fees.rs, and by one unit test of
//! its own at the bottom, which the audit judges and `audit --fix` leaves alone.

/// Called by the kept case and the redundant one, checked by the kept case only.
pub fn add_fee(cents: i64, percent: i64) -> i64 {
    if percent > 0 {
        return cents + cents * percent / 100;
    }
    cents
}

/// Called only by the case that unwraps what it returns and checks nothing else.
pub fn band_for(cents: i64) -> Option<&'static str> {
    if cents > 500 {
        return Some("large");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Inside its source file: judged by the audit, never rewritten or removed.
    #[test]
    fn adds_nothing_at_zero_percent() {
        assert_eq!(add_fee(200, 0), 200);
    }
}
