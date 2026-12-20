# One spec with one case of each shape `covergen audit` acts on for pytest.
# The comments say what the audit is expected to report; src/fixtures.test.ts
# is what proves it. No case name is a substring of another, since the runner
# selects a case with -k.
import pytest

from tally.fees import add_fee, band_for, clamp, waive_fee


# keeps: calls the code and checks what came back.
def test_adds_fee_and_rounds():
    assert add_fee(200, 0.05) == 210


# weak: runs band_for, which nothing else reaches, and asserts nothing, so no
# planted bug in it can make the case fail. It covers lines no other case
# does, so it is not removable: a rewrite candidate.
def test_bands_large_amount():
    band_for(900)


# keeps: a decorated case, its decorator arguments over several lines.
@pytest.mark.parametrize(
    ("amount", "member", "expected"),
    [(300, True, 0), (300, False, 300)],
)
def test_waives_member_fee(amount, member, expected):
    assert waive_fee(amount, member) == expected


class TestClamp:
    # redundant: same lines as the kept case, and it asserts on an input, so
    # no planted bug in add_fee can make it fail.
    def test_leaves_amount_alone(self):
        amount = 200
        add_fee(amount, 0.05)
        assert amount == 200

    # keeps: a method of the class, the sibling a cut must leave alone.
    def test_clamps_below_zero(self):
        assert clamp(-5) == 0
        assert clamp(7) == 7
