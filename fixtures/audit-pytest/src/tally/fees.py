# Invented fee helpers for the audit fixture. tests/test_fees.py says which
# case reaches which function.


def add_fee(amount: int, rate: float) -> int:
    # Called by the kept case and the redundant one, checked by the kept case only.
    return round(amount * (1 + rate))


def band_for(amount: int) -> str:
    # Called only by the case that asserts nothing about what it returns.
    if amount > 500:
        return "large"
    return "small"


def waive_fee(amount: int, member: bool) -> int:
    # Called only by the decorated case.
    if member:
        return 0
    return amount


def clamp(amount: int) -> int:
    # Called only by the kept case inside the test class.
    if amount < 0:
        return 0
    return amount
