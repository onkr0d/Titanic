"""Runs the real audio step inside the backend image, at lengths that have broken ffmpeg's noise removal.

It works in blocks of 480 samples, and ffmpeg 9.1 reads past the end of a shorter last one.
"""

import json
import logging
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, "/app")
os.environ["ENABLE_RNNOISE"] = "true"

from jobs import job  # noqa: E402

# The step falls back to an undenoised mix by itself, but logs an error when it does.
problems = []
handler = logging.Handler(logging.ERROR)
handler.emit = lambda record: problems.append(f"{record.getMessage()}: {getattr(record, 'stderr', '')[-300:]}")
logging.getLogger().addHandler(handler)


def ffmpeg(*args):
    return subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, capture_output=True, text=True)


with tempfile.TemporaryDirectory() as folder:
    for leftover in (0, 1, 64, 240):
        samples = 48000 * 5 + leftover
        clip, mixed = f"{folder}/clip.mkv", f"{folder}/mixed.mp4"
        ffmpeg(
            "-f", "lavfi", "-i", "color=s=64x64:r=10:d=5",
            "-f", "lavfi", "-i", f"anoisesrc=r=48000:a=0.001,aformat=channel_layouts=stereo,atrim=end_sample={samples}",
            "-f", "lavfi", "-i", f"aevalsrc='0.5*sin(440*2*PI*t)*sin(3*2*PI*t)':s=48000,aformat=channel_layouts=stereo,atrim=end_sample={samples}",
            "-map", "0", "-map", "1", "-map", "2", "-c:a", "flac", clip,
        )  # fmt: skip
        for _ in range(5):
            before = len(problems)
            result = job.process_audio_with_rnnoise(clip, mixed)
            streams = json.loads(
                subprocess.run(
                    ["ffprobe", "-v", "error", "-select_streams", "a", "-show_streams", "-of", "json", mixed],
                    check=True, capture_output=True, text=True,
                ).stdout
            )["streams"] if result else []  # fmt: skip
            if len(streams) != 3:
                problems.append(f"{leftover} samples left over: got {len(streams)} audio tracks, not 3")
            if len(problems) > before:
                break

print("\n".join(problems) or "ok")
sys.exit(bool(problems))
