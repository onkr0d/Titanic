from types import SimpleNamespace

import requests

import jobs.job as job
import playback
from jobs import metrics


def test_upload_sends_the_clip_and_returns_the_path(tmp_path, monkeypatch):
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

    assert job._send_video_to_umbrel(str(clip), queued) == "Games/a_1.mp4"
    assert b"video bytes" in sent[0] and b"Games" in sent[0]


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
