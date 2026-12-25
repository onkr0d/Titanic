"""Runs real MKVs through the pipeline inside the backend image, and checks what comes out."""

import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, "/app")

from jobs import job, metrics  # noqa: E402

metrics.get_collection = lambda name=None: None

SUBTITLES = "1\n00:00:00,000 --> 00:00:01,000\nhello\n"
CASES = {
    # name: (video encoder, audio tracks, subtitles, expected file, expected audio tracks)
    "h264": ("libx264", 1, False, "clip.mp4", 1),
    "h265": ("libx265", 1, False, "clip.mp4", 1),
    "h265 with mic": ("libx265", 2, False, "clip.mp4", 3),
    "silent": ("libx264", 0, False, "clip.mp4", 0),
    "subtitles": ("libx265", 1, True, "clip.mkv", 1),
}


def run(*cmd, **kwargs):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kwargs).stdout


problems = []
for name, (encoder, audio, subtitles, expected, tracks) in CASES.items():
    with tempfile.TemporaryDirectory() as folder:
        for sub in ("uncompressed", "compressed"):
            os.mkdir(f"{folder}/{sub}")
        clip = f"{folder}/uncompressed/clip.mkv"
        inputs = ["-f", "lavfi", "-i", "testsrc=s=128x72:r=10:d=2"]
        for _ in range(audio):
            inputs += ["-f", "lavfi", "-i", "sine=r=48000:d=2"]
        if subtitles:
            inputs += ["-f", "srt", "-i", "-"]
        maps = [a for i in range(1 + audio + subtitles) for a in ("-map", str(i))]
        run(
            "ffmpeg", "-v", "error", *inputs, *maps, "-c:v", encoder, "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-c:s", "ass", clip, input=SUBTITLES,
        )  # fmt: skip

        [made] = job.compress_video(clip)
        probe = json.loads(run("ffprobe", "-v", "error", "-show_streams", "-of", "json", made))["streams"]
        video = next(s for s in probe if s["codec_type"] == "video")
        with open(made, "rb") as f:
            data = f.read()
        checks = {
            f"is {os.path.basename(made)}": os.path.basename(made) == expected,
            f"video is {video['codec_name']}": video["codec_name"] == "hevc",
            "has the right audio tracks": sum(s["codec_type"] == "audio" for s in probe) == tracks,
            "keeps subtitles": any(s["codec_type"] == "subtitle" for s in probe) == subtitles,
            "leaves nothing behind": os.listdir(f"{folder}/uncompressed") == [],
        }
        if expected.endswith(".mp4"):
            checks[f"tag is {video['codec_tag_string']}"] = video["codec_tag_string"] == "hvc1"
            checks["starts quickly"] = 0 < data.find(b"moov") < data.find(b"mdat")
        problems += [f"{name}: failed '{check}'" for check, ok in checks.items() if not ok]

print("\n".join(problems) or "ok")
sys.exit(bool(problems))
