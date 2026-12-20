import subprocess
import uuid
from types import SimpleNamespace

import pytest
import requests

import jobs.job as job
import playback
from jobs import metrics, thumbnail

KEY = uuid.uuid4().hex


def test_upload_sends_the_thumbnail_and_returns_the_path(tmp_path, monkeypatch):
    clip = tmp_path / "a.mp4"
    clip.write_bytes(b"video bytes")
    sent = []

    def post(url, data, headers, timeout):
        sent.append(data.read())
        return SimpleNamespace(
            raise_for_status=lambda: None, json=lambda: {"path": "Games/a_1.mp4"}
        )

    monkeypatch.setattr(job, "generate_fresh_auth_headers", lambda meta: {})
    monkeypatch.setattr(requests, "post", post)
    queued = SimpleNamespace(meta={"user_uid": "u", "X-Folder": "Games"})

    monkeypatch.setattr(thumbnail, "build", lambda source: b"\xff\xd8\xffjpeg")
    assert job._send_video_to_umbrel(str(clip), queued) == "Games/a_1.mp4"
    assert b'name="thumbnail"' in sent[0] and b"\xff\xd8\xffjpeg" in sent[0]

    def fail(source):
        raise subprocess.CalledProcessError(1, "ffmpeg", stderr=b"broken")

    monkeypatch.setattr(thumbnail, "build", fail)
    assert job._send_video_to_umbrel(str(clip), queued) == "Games/a_1.mp4"
    assert b'name="thumbnail"' not in sent[1] and b"video bytes" in sent[1]


def test_delivery_links_the_transcode_to_its_clips(tmp_path, monkeypatch):
    files = [tmp_path / "a.mp4", tmp_path / "a_10MB.mp4"]
    for f in files:
        f.write_bytes(b"v")
    current = SimpleNamespace(
        meta={},
        retries_left=1,
        save_meta=lambda: None,
        dependency=SimpleNamespace(
            meta={"metrics_doc": "doc"}, return_value=lambda refresh: [str(f) for f in files]
        ),
    )
    linked = []
    monkeypatch.setattr(job.rq, "get_current_job", lambda: current)
    monkeypatch.setattr(job, "_send_video_to_umbrel", lambda f, j: f"Games/{f.rsplit('/', 1)[-1]}")
    monkeypatch.setattr(metrics, "record_clip", lambda *args: linked.append(args))
    job.upload_video_to_umbrel()
    assert linked == [
        ("doc", playback.clip_id("Games/a.mp4")),
        ("doc", playback.clip_id("Games/a_10MB.mp4")),
    ]


def test_backfill_makes_only_missing_thumbnails(monkeypatch):
    monkeypatch.setenv("PLAYBACK_KEY", KEY)
    monkeypatch.setenv("UMBREL_SERVER_URL", "http://umbrel")
    clips = [
        {"path": "has one.mp4", "thumbnail": True},
        {"path": "broken.mp4", "thumbnail": False},
        {"path": "Games/needs #1?.mp4", "thumbnail": False},
    ]
    made, put = [], []

    def build(source):
        made.append(source)
        if "broken" in source:
            raise subprocess.TimeoutExpired("ffmpeg", 1)
        return b"jpeg"

    ok = SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"clips": clips})
    monkeypatch.setattr(thumbnail, "build", build)
    monkeypatch.setattr(requests, "get", lambda url, headers, timeout: ok)
    monkeypatch.setattr(
        requests, "put", lambda url, data, headers, timeout: put.append((url, data)) or ok
    )
    assert thumbnail.backfill() == 1
    assert len(made) == 2
    assert playback.is_valid(KEY, made[1].removeprefix("http://umbrel"))
    assert put == [("http://umbrel/api/thumbnail/Games/needs%20%231%3F.mp4", b"jpeg")]


def test_backfill_needs_a_key(monkeypatch):
    monkeypatch.delenv("PLAYBACK_KEY", raising=False)
    with pytest.raises(SystemExit):
        thumbnail.backfill()
