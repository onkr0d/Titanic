"""Signed playback links. Caddy checks them through /internal/verify before proxying
to the Umbrel, which checks them again (titanic/src/playback.rs is the twin of this)."""

import hashlib
import hmac
import os
import time
from urllib.parse import parse_qs, quote, unquote

MIN_KEY_LENGTH = 32
LINK_HOURS = 12


def get_key():
    """The key shown on the Umbrel app's settings page, or None if it isn't usable."""
    key = os.environ.get("PLAYBACK_KEY", "").strip()
    return key if len(key) >= MIN_KEY_LENGTH else None


def sign(key, path, exp):
    """`path` is the decoded URL path, so the two sides can't disagree over encoding."""
    return hmac.new(key.encode(), f"{path}\n{exp}".encode(), hashlib.sha256).hexdigest()


def link(key, prefix, clip_path):
    # Rounded to the hour so a link stays the same between page loads and caches.
    exp = (int(time.time()) // 3600 + 1 + LINK_HOURS) * 3600
    path = f"/{prefix}/{clip_path}"
    return f"{quote(path)}?exp={exp}&sig={sign(key, path, exp)}"


def auth_header(key, path):
    """Lets unattended jobs call the Umbrel without a Firebase login."""
    exp = int(time.time()) + 300
    return {"Authorization": f"Signed {exp}:{sign(key, path, exp)}"}


def is_valid(key, uri):
    """Whether a raw request URI carries a current signature for its own path."""
    raw_path, _, query = uri.partition("?")
    try:
        path = unquote(raw_path, errors="strict")
        params = parse_qs(query)
        exp, sig = int(params["exp"][0]), params["sig"][0]
        expected = sign(key, path, exp)
    except (KeyError, ValueError):
        return False
    return hmac.compare_digest(expected.encode(), sig.encode()) and exp >= time.time()


def clip_id(clip_path):
    """Names a clip in URLs and analytics without revealing its filename."""
    return hashlib.sha256(clip_path.encode()).hexdigest()[:16]


def with_links(key, clip):
    url = link(key, "v", clip["path"])
    return {
        **clip,
        "id": clip_id(clip["path"]),
        "url": url,
        "download_url": f"{url}&dl=1",
        "thumbnail_url": link(key, "t", clip["path"]) if clip.get("thumbnail") else None,
    }
