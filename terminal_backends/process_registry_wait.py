"""The observation window shared by process wait and its tool deadline floor."""

DEFAULT_WAIT_TIMEOUT = 300
MAX_WAIT_TIMEOUT = 1800


def max_wait_timeout() -> int:
    """Cap independent of the foreground TERMINAL_TIMEOUT."""
    return MAX_WAIT_TIMEOUT


def effective_wait_timeout(requested: float | None) -> float:
    return min(requested if requested is not None else DEFAULT_WAIT_TIMEOUT, max_wait_timeout())


def process_deadline_floor(args: dict) -> float | None:
    """Only wait blocks; its observation timeout must fire before the generic deadline."""
    if args.get("action") != "wait":
        return None
    try:
        requested = float(args["timeout"]) if args.get("timeout") is not None else None
    except (ValueError, TypeError):
        requested = None
    return effective_wait_timeout(requested) if requested is None or requested > 0 else None
