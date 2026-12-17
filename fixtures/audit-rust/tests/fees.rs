//! One integration test file with one case of each shape `covergen audit` acts
//! on for cargo. The comments say what the audit is expected to report;
//! src/fixtures.test.ts is what proves it. Keep the case names stable.

use audit_rust::fees::{add_fee, band_for};

// keeps: calls the code and checks what came back.
#[test]
fn adds_the_fee() {
    assert_eq!(add_fee(200, 5), 210);
}

// weak_static: runs band_for, which nothing else reaches, and only unwraps
// what comes back. That catches a bug that returns None and no other, so the
// case is weak but not removable: a rewrite candidate.
#[test]
fn bands_a_large_amount() {
    band_for(900).unwrap();
}

// redundant: same lines as the kept case, and it checks an input, so no
// planted bug in add_fee can make it fail.
#[test]
fn leaves_the_amount_alone() {
    let cents = 200;
    add_fee(cents, 5);
    assert_eq!(cents, 200);
}
