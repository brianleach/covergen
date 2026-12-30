def late_fine(days: int) -> int:
    """Nothing for the first day late, then 3 a day, and never more than 20."""
    if days <= 1:
        return 0
    fine = days * 3
    if fine > 20:
        return 20
    return fine
