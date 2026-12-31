"""Pure count classifier; no real input listener, raw keys or coordinates."""
def classify(mode, available, keys, clicks, motion_windows, *, demonstrator=False, typing_task=False):
    if mode not in ("quiet","practice") or demonstrator or typing_task:
        return "disabled"
    if not available:
        return "unavailable"
    if any(type(n) is not int or n<0 for n in (keys,clicks,motion_windows)):
        raise ValueError("invalid count")
    if mode=="quiet":
        return "review" if keys>=3 or clicks>=3 or motion_windows>=2 else "normal"
    return "review" if keys>=60 or clicks>=20 else "normal"
