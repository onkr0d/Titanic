"""MKV uploads come out as MP4, because iPhones can't play MKV."""

import os
import subprocess

import pytest

import jobs.job as job

VIDEO = {"codec_type": "video", "codec_name": "h264"}
AAC = {"codec_type": "audio", "codec_name": "aac"}
SUBTITLES = {"codec_type": "subtitle", "codec_name": "ass"}
FONT = {"codec_type": "attachment"}


@pytest.fixture
def mkv(pipeline, monkeypatch):
    """`pipeline` for an MKV upload holding the given tracks."""
    source, output, calls = pipeline
    renamed = source.replace(".mp4", ".mkv")
    os.rename(source, renamed)

    def run(*tracks, **kwargs):
        monkeypatch.setattr(job, "_probe_quietly", lambda f: {"streams": list(tracks)})
        made = job.compress_video(renamed, **kwargs)
        assert not os.path.exists(renamed), "the upload should be cleaned up"
        return [os.path.basename(f) for f in made]

    return run


def test_an_mkv_becomes_an_mp4(mkv):
    assert mkv(VIDEO, AAC, AAC) == ["clip.mp4"]


def test_size_limited_copies_are_mp4_too(mkv, monkeypatch):
    monkeypatch.setattr(job, "fits_target", lambda path, mb: False)
    assert mkv(VIDEO, AAC, target_size_mb=10) == ["clip.mp4", "clip_10MB.mp4"]


@pytest.mark.parametrize(
    "tracks",
    [
        (),
        (AAC,),
        (VIDEO, AAC, SUBTITLES),
        (VIDEO, AAC, FONT),
        (VIDEO, VIDEO),
        (VIDEO, {"codec_type": "audio", "codec_name": "truehd"}),
    ],
)
def test_an_mkv_stays_when_an_mp4_would_lose_something(mkv, tracks):
    assert mkv(*tracks) == ["clip.mkv"]


@pytest.fixture
def hevc(mkv, monkeypatch):
    monkeypatch.setattr(job, "is_h265_video", lambda f, codec=None: True)
    return mkv


def test_h265_is_repackaged_without_encoding(hevc, monkeypatch):
    commands = []

    def run(cmd, **kwargs):
        commands.append(cmd)
        with open(cmd[-1], "wb") as f:
            f.write(b"mp4")

    monkeypatch.setattr(job.subprocess, "run", run)
    assert hevc(VIDEO, AAC) == ["clip.mp4"]
    [command] = commands
    assert command[command.index("-c") + 1] == "copy"


def test_h265_is_delivered_as_mkv_if_repackaging_fails(hevc, monkeypatch, tmp_path):
    def run(cmd, **kwargs):
        with open(cmd[-1], "wb") as f:
            f.write(b"partial")
        raise subprocess.CalledProcessError(1, cmd, stderr="no")

    monkeypatch.setattr(job.subprocess, "run", run)
    assert hevc(VIDEO, AAC) == ["clip.mkv"]
    assert os.listdir(tmp_path / "compressed") == ["clip.mkv"]
