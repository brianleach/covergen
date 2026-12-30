# Every line of fines.py runs here, and one planted bug still gets past: the
# ceiling moving from 20 to 21, which takes a fine of exactly 21 to see.
from library.fines import late_fine


def test_first_day_is_free():
    assert late_fine(1) == 0


def test_charges_by_the_day():
    assert late_fine(2) == 6


def test_stops_at_the_ceiling():
    assert late_fine(10) == 20
