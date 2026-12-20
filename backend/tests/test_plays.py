import logging
from datetime import UTC, datetime, timedelta

import pytest

import plays
from jobs import metrics
from test_playback import client  # noqa: F401

REPORT = {
    "play_id": "3f2b8c1e-9a55-4c1d-8f52-0d6f0b7f9a11",
    "clip_id": "0123456789abcdef",
    "folder": "RV There Yet?",
    "device": "phone",
    "duration": 100,
    "elapsed": 60,
    "watched": 45.25,
    "furthest": 89,
}


def test_a_report_becomes_a_document():
    _, fields = plays.parse(REPORT, "a@example.com")
    assert fields["viewer_email"] == "a@example.com"
    assert fields["watched_seconds"] == 45.2
    assert abs(datetime.now(UTC) - fields["started_at"] - timedelta(seconds=60)) < timedelta(seconds=5)
    assert fields["finished"] is False
    assert fields["downloaded"] is False


def test_finished_at_ninety_percent():
    assert plays.parse({**REPORT, "furthest": 90}, "a")[1]["finished"] is True
    assert plays.parse({**REPORT, "furthest": 5, "duration": 0}, "a")[1]["finished"] is False


def test_documents_belong_to_one_viewing_by_one_person():
    first = plays.parse(REPORT, "a")[0]
    assert plays.parse({**REPORT, "watched": 99}, "a")[0] == first
    assert plays.parse(REPORT, "b")[0] != first


@pytest.mark.parametrize(
    "change",
    [
        {"play_id": "../x"},
        {"clip_id": "secret filename.mp4"},
        {"clip_id": None},
        {"folder": 5},
        {"device": "fridge"},
        {"watched": "long"},
        {"watched": float("nan")},
        {"duration": True},
    ],
)
def test_bad_reports_are_refused(change):
    with pytest.raises(ValueError):
        plays.parse({**REPORT, **change}, "a")


def test_numbers_are_kept_in_range():
    _, fields = plays.parse({**REPORT, "watched": -5, "duration": 1e12}, "a")
    assert fields["watched_seconds"] == 0
    assert fields["duration_seconds"] == plays.MAX_SECONDS


def test_route_stores_the_report(client, monkeypatch):  # noqa: F811
    stored = []
    monkeypatch.setattr(plays, "record", lambda *args: stored.append(args))
    assert client("POST", "/api/plays", json=REPORT)[0] == 204
    assert stored[0][1]["viewer_email"] == "dev@example.com"
    assert client("POST", "/api/plays", json=[])[0] == 400
    assert client("POST", "/api/plays", data="junk")[0] == 400
    assert len(stored) == 1


def test_firestore_failure_is_logged_not_raised(monkeypatch, caplog):
    def broken(name):
        assert name == "plays"
        raise RuntimeError("firestore is down")

    monkeypatch.setattr(metrics, "get_collection", broken)
    with caplog.at_level(logging.ERROR):
        plays.record("id", {})
    assert "firestore is down" in caplog.text
