import logging
import os
import subprocess

import pytest

import jobs.job as job


@pytest.fixture
def mix(tmp_path, monkeypatch):
    """Run the audio step with `_mix_audio` faked; `broken` holds the mixes that fail."""
    monkeypatch.setenv("ENABLE_RNNOISE", "true")
    monkeypatch.setattr(job, "get_audio_streams", lambda f: [{}, {}])
    exists = os.path.exists
    monkeypatch.setattr(job.os.path, "exists", lambda p: str(p).endswith(".rnnn") or exists(p))
    output = tmp_path / "out.mp4"
    tried = []

    def run(broken=()):
        def fake(input_file, output_file, mic_filter, mic_description):
            tried.append((mic_description, "arnndn" in mic_filter))
            output.write_bytes(b"partial")
            if mic_description in broken:
                raise subprocess.CalledProcessError(-11, "ffmpeg", stderr="it broke")

        monkeypatch.setattr(job, "_mix_audio", fake)
        return job.process_audio_with_rnnoise("in.mp4", str(output)), tried, output

    return run


def test_noise_removal_is_used_when_it_works(mix):
    result, tried, output = mix()
    assert result == str(output)
    assert tried == [("denoised mic", True)]


def test_the_mic_is_kept_when_noise_removal_breaks(mix, caplog):
    with caplog.at_level(logging.ERROR):
        result, tried, output = mix(broken={"denoised mic"})
    assert result == str(output)
    assert tried == [("denoised mic", True), ("mic", False)]
    assert [r.getMessage() for r in caplog.records] == ["Audio mix with denoised mic failed (exit -11)"]
    assert caplog.records[0].stderr == "it broke"


def test_nothing_is_left_behind_when_every_mix_fails(mix):
    result, _, output = mix(broken={"denoised mic", "mic"})
    assert result is None
    assert not output.exists()
