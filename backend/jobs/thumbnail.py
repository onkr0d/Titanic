"""Clip thumbnails. Made here because the Umbrel is too slow to run ffmpeg.

For clips that don't have one yet: python -m jobs.thumbnail
"""

import logging
import os
import subprocess
import sys
from urllib.parse import quote

import requests

import playback

logger = logging.getLogger(__name__)

TIMEOUT_SECONDS = 120


def _duration(source):
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", source],
        capture_output=True,
        text=True,
        check=True,
        timeout=TIMEOUT_SECONDS,
    )
    try:
        return float(result.stdout)
    except ValueError:
        return 0.0


def build(source):
    """A JPEG of a representative frame from a file or URL. Raises on failure."""
    cmd = [
        "ffmpeg", "-v", "error",
        # Past any fade-in; a seek before -i skips straight there.
        "-ss", f"{_duration(source) * 0.1:.2f}",
        "-i", source,
        "-map", "0:v:0",
        "-vf", "thumbnail=30,scale=640:-2",
        "-frames:v", "1",
        "-q:v", "4",
        "-pix_fmt", "yuvj420p",
        "-f", "mjpeg", "pipe:1",
    ]  # fmt: skip
    result = subprocess.run(cmd, capture_output=True, check=True, timeout=TIMEOUT_SECONDS)
    if not result.stdout:
        raise RuntimeError("ffmpeg produced no frame")
    return result.stdout


def build_quietly(source):
    """For uploads: a clip without a thumbnail beats no clip."""
    try:
        return build(source)
    except Exception as e:
        # Not logger.exception: ffmpeg's command line holds the filename, stderr the reason.
        detail = (getattr(e, "stderr", None) or b"")[-500:]
        logger.error("Thumbnail failed: %s %s", type(e).__name__, detail)
        return None


def backfill():
    """Make the missing thumbnails. Safe to stop and rerun. Returns how many failed."""
    key = playback.get_key()
    if not key:
        raise SystemExit("PLAYBACK_KEY is missing or too short")
    base = os.environ.get("UMBREL_SERVER_URL", "http://umbrel:3029")

    response = requests.get(
        f"{base}/api/library", headers=playback.auth_header(key, "/api/library"), timeout=60
    )
    response.raise_for_status()
    missing = [c["path"] for c in response.json()["clips"] if not c["thumbnail"]]
    logger.info("%d clips need a thumbnail", len(missing))

    failed = 0
    for n, path in enumerate(missing, 1):
        url = f"/api/thumbnail/{path}"
        try:
            jpeg = build(base + playback.link(key, "v", path))
            requests.put(
                base + quote(url), data=jpeg, headers=playback.auth_header(key, url), timeout=60
            ).raise_for_status()
            logger.info("%d/%d %s", n, len(missing), path)
        except (requests.RequestException, subprocess.SubprocessError, RuntimeError) as e:
            failed += 1
            # Not the exception itself, which can hold the signed link.
            logger.warning("%d/%d %s failed: %s", n, len(missing), path, type(e).__name__)
    logger.info("Done: %d made, %d failed", len(missing) - failed, failed)
    return failed


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    sys.exit(1 if backfill() else 0)
