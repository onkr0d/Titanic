import asyncio
from types import SimpleNamespace

import pytest
import requests

import jobs.job as job


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setenv("IS_DEV", "true")  # else importing app demands credentials CI lacks
    import app

    return app


@pytest.fixture
def upload(tmp_path, monkeypatch):
    """A two-file upload job; `down` holds the names Umbrel currently refuses."""
    files = [tmp_path / "clip.mp4", tmp_path / "clip_10MB.mp4"]
    for f in files:
        f.write_bytes(b"v")
    paths = [str(f) for f in files]
    current = SimpleNamespace(
        meta={},
        retries_left=3,
        dependency=SimpleNamespace(return_value=lambda refresh: paths),
        save_meta=lambda: None,
    )
    state = SimpleNamespace(files=files, job=current, sent=[], down=set())

    def send(path, _job):
        name = path.rsplit("/", 1)[-1]
        if name in state.down:
            raise requests.exceptions.ConnectionError("umbrel is down")
        state.sent.append(name)

    monkeypatch.setattr(job.rq, "get_current_job", lambda: current)
    monkeypatch.setattr(job, "_send_video_to_umbrel", send)
    return state


def test_delivered_files_are_deleted(upload):
    job.upload_video_to_umbrel()
    assert upload.sent == ["clip.mp4", "clip_10MB.mp4"]
    assert not any(f.exists() for f in upload.files)


def test_undelivered_files_survive_and_only_they_are_retried(upload):
    upload.down = {"clip_10MB.mp4"}
    with pytest.raises(requests.exceptions.ConnectionError):
        job.upload_video_to_umbrel()
    assert [f.exists() for f in upload.files] == [False, True]

    # The ffmpeg result has expired by the time Umbrel is back.
    upload.job.dependency = None
    upload.down = set()
    job.upload_video_to_umbrel()
    assert upload.sent == ["clip.mp4", "clip_10MB.mp4"]
    assert not upload.files[1].exists()


def test_files_are_kept_after_the_last_retry(upload):
    upload.down = {"clip.mp4"}
    upload.job.retries_left = 0
    with pytest.raises(requests.exceptions.ConnectionError):
        job.upload_video_to_umbrel()
    assert all(f.exists() for f in upload.files)


def test_retries_last_about_three_days(app):
    assert 70 <= sum(app.UPLOAD_RETRY.intervals) / 3600 <= 74


@pytest.mark.parametrize(
    "name, processing, waiting, expected",
    [
        ("clip.mp4", None, None, "clip.mp4"),
        ("clip.mp4", None, "other.mp4", "clip.mp4"),
        ("clip.mp4", None, "clip.mp4", "clip_1.mp4"),
        ("clip.mp4", None, "clip_10MB.mp4", "clip_1.mp4"),
        ("clip.mov", "clip.mp4", None, "clip.mov"),
        # An MKV comes out as an MP4
        ("clip.mkv", None, None, "clip.mkv"),
        ("clip.mkv", None, "clip.mp4", "clip_1.mkv"),
        ("clip.mkv", None, "clip_10MB.mp4", "clip_1.mkv"),
        ("clip.mkv", "clip.mp4", None, "clip_1.mkv"),
        ("clip.mp4", "clip.mkv", None, "clip_1.mp4"),
        ("clip.mp4", None, "clip.mkv", "clip_1.mp4"),
    ],
)
def test_new_upload_avoids_names_in_use(
    app, tmp_path, monkeypatch, name, processing, waiting, expected
):
    for kind in ("UNCOMPRESSED_FOLDER", "COMPRESSED_FOLDER"):
        (tmp_path / kind).mkdir()
        monkeypatch.setitem(app.app.config, kind, str(tmp_path / kind))
    monkeypatch.setattr(app, "is_safe_path", lambda path: True)
    if processing:
        (tmp_path / "UNCOMPRESSED_FOLDER" / processing).write_bytes(b"old")
    if waiting:
        (tmp_path / "COMPRESSED_FOLDER" / waiting).write_bytes(b"old")
    part = tmp_path / "upload.part"
    part.write_bytes(b"new")
    file = SimpleNamespace(
        filename=name,
        stream=SimpleNamespace(name=str(part)),
        close=lambda: None,
    )

    async def claim():
        async with app.app.app_context():
            path = app._claim_upload_path(file)
            app.g._upload_final_path = None
            return path

    claimed = asyncio.run(claim())
    assert claimed == str(tmp_path / "UNCOMPRESSED_FOLDER" / expected)
    left = {p.name for p in (tmp_path / "UNCOMPRESSED_FOLDER").iterdir()}
    assert left == {expected, processing} - {None}
