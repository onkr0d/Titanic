"""One Firestore document per viewing, for Titanic Wrapped.

Holds a clip ID rather than a filename, like the transcode metrics it joins to.
"""

import hashlib
import math
import re
from datetime import UTC, datetime, timedelta

from jobs import metrics

COLLECTION = "plays"

# Plex's default, so Wrapped's numbers stay comparable.
FINISHED_AT = 0.9
MAX_SECONDS = 24 * 3600
DEVICES = {"phone", "tablet", "desktop", "tv"}


def _seconds(data, name):
    value = data.get(name, 0)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(name)
    return round(min(max(value, 0), MAX_SECONDS), 1)


def parse(data, viewer_email):
    """Validate one report from the player. Returns (document ID, fields); raises ValueError.

    The player resends running totals for the same viewing, so each report replaces the last.
    """
    if not isinstance(data, dict):
        raise ValueError("body")
    for name, pattern in (("play_id", r"[0-9a-f-]{36}"), ("clip_id", r"[0-9a-f]{16}")):
        if not isinstance(data.get(name), str) or not re.fullmatch(pattern, data[name]):
            raise ValueError(name)
    folder = data.get("folder", "")
    if not isinstance(folder, str) or len(folder) > 1024:
        raise ValueError("folder")
    if data.get("device") not in DEVICES:
        raise ValueError("device")

    now = datetime.now(UTC)
    duration = _seconds(data, "duration")
    furthest = _seconds(data, "furthest")
    fields = {
        "viewer_email": viewer_email,
        "clip_id": data["clip_id"],
        "folder": folder,
        "device": data["device"],
        "started_at": now - timedelta(seconds=_seconds(data, "elapsed")),
        "updated_at": now,
        "duration_seconds": duration,
        "watched_seconds": _seconds(data, "watched"),
        "finished": duration > 0 and furthest >= duration * FINISHED_AT,
        "downloaded": data.get("downloaded") is True,
    }
    # Includes the viewer, so nobody can overwrite someone else's viewing.
    doc_id = hashlib.sha256(f"{viewer_email}\n{data['play_id']}".encode()).hexdigest()
    return doc_id, fields


@metrics.never_raises
def record(doc_id, fields):
    collection = metrics.get_collection(COLLECTION)
    if collection is not None:
        collection.document(doc_id).set(
            fields, merge=True, timeout=metrics.WRITE_TIMEOUT_SECONDS
        )
