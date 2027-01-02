import asyncio
import json
import logging
import time
import uuid
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
import requests

import playback

KEY = uuid.uuid4().hex
CLIP = "RV There Yet?/it's 100% él.mp4"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("IS_DEV", "true")
    monkeypatch.setenv("PLAYBACK_KEY", KEY)
    import app

    monkeypatch.setattr(app, "DEV_AUTH_BYPASS", True)

    def call(method, path, **kwargs):
        async def go():
            response = await app.app.test_client().open(path, method=method, **kwargs)
            return response.status_code, await response.get_json(silent=True)

        return asyncio.run(go())

    call.app = app
    return call


def verify(client, uri):
    return client("GET", "/internal/verify", headers={"X-Forwarded-Uri": uri})[0]


def test_signature_matches_the_umbrel():
    # Shared with the tests in titanic/src/playback.rs.
    vector = json.loads((Path(__file__).parents[2] / "tests/playback-vector.json").read_text("utf-8"))
    assert playback.sign(vector["key"], vector["path"], vector["exp"]) == vector["sig"]


@pytest.mark.parametrize("key", [None, "", "short"])
def test_unusable_key_is_none(monkeypatch, key):
    monkeypatch.delenv("PLAYBACK_KEY", raising=False)
    if key is not None:
        monkeypatch.setenv("PLAYBACK_KEY", key)
    assert playback.get_key() is None


def test_thumbnail_links_stay_the_same_for_a_week(monkeypatch):
    week = playback.THUMBNAIL_PERIOD
    start = int(time.time()) // week * week

    def at(seconds, prefix):
        monkeypatch.setattr(playback.time, "time", lambda: start + seconds)
        return playback.link(KEY, prefix, CLIP)

    first = at(0, "t")
    assert at(week - 1, "t") == first
    assert playback.is_valid(KEY, first), "must outlive the last page that got it"
    assert at(week, "t") != first
    assert at(0, "v") != at(3600, "v")


def test_links_verify_and_last_12_hours():
    uri = playback.link(KEY, "v", CLIP)
    exp = int(parse_qs(urlsplit(uri).query)["exp"][0])
    assert 12 * 3600 <= exp - time.time() <= 13 * 3600
    assert playback.is_valid(KEY, uri)
    assert playback.is_valid(KEY, f"{uri}&dl=1")


@pytest.mark.parametrize(
    "change",
    [
        lambda u: u.replace("/v/", "/t/"),
        lambda u: u.replace("100", "101"),
        lambda u: u.replace("exp=1", "exp=2"),
        lambda u: u.partition("?")[0],
        lambda u: u.replace("sig=", "sig=é"),
        lambda u: u.replace("exp=", "exp=x"),
        lambda u: u.replace("%C3%A9", "%FF"),
        lambda u: "",
    ],
)
def test_altered_links_fail(change):
    assert not playback.is_valid(KEY, change(playback.link(KEY, "v", CLIP)))


def test_expired_and_foreign_links_fail():
    past = int(time.time()) - 1
    sig = playback.sign(KEY, "/v/a.mp4", past)
    assert not playback.is_valid(KEY, f"/v/a.mp4?exp={past}&sig={sig}")
    assert not playback.is_valid(KEY, playback.link("x" * 32, "v", "a.mp4"))


def test_verify_route_needs_no_login(client, monkeypatch):
    monkeypatch.setattr(client.app, "DEV_AUTH_BYPASS", False)
    assert verify(client, playback.link(KEY, "v", CLIP)) == 204
    assert verify(client, "/v/a.mp4") == 403
    assert client("GET", "/api/library")[0] == 401

    monkeypatch.delenv("PLAYBACK_KEY")
    assert verify(client, playback.link(KEY, "v", CLIP)) == 403


def test_library_adds_working_links(client, monkeypatch):
    clips = [{"path": CLIP, "thumbnail": True}, {"path": "a.mp4", "thumbnail": False}]

    async def umbrel(path, timeout):
        return {"clips": clips, "people": [{"name": "Ada", "hidden": True}]}

    monkeypatch.setattr(client.app, "_umbrel_get", umbrel)
    status, body = client("GET", "/api/library")
    first, second = body["clips"]
    assert status == 200
    for url in (first["url"], first["download_url"], first["thumbnail_url"], second["url"]):
        assert verify(client, url) == 204
    assert second["thumbnail_url"] is None
    assert first["id"] != second["id"]
    assert first["path"] == CLIP
    assert body["people"] == [{"name": "Ada", "hidden": True}]


@pytest.mark.parametrize(
    "user, allowed, status",
    [
        ({"email": "Me@Example.com", "email_verified": True}, "friend@example.com, me@example.com", 200),
        ({"email": "guest@example.com", "email_verified": True}, "me@example.com", 403),
        ({"email": "me@example.com", "email_verified": False}, "me@example.com", 403),
        ({"email": "me@example.com"}, "me@example.com", 403),
        ({"email_verified": True}, "me@example.com", 403),
        ({"email": "", "email_verified": True}, "", 403),
        ({"email": "me@example.com", "email_verified": True}, None, 403),
    ],
)
def test_only_listed_accounts_see_the_library(client, monkeypatch, user, allowed, status):
    asked = []

    async def umbrel(path, timeout):
        asked.append(path)
        return {"clips": [{"path": CLIP, "thumbnail": True}]}

    monkeypatch.setattr(client.app, "DEV_AUTH_BYPASS", False)
    monkeypatch.setattr(client.app.app_check, "verify_token", lambda token: {})
    monkeypatch.setattr(client.app.auth, "verify_id_token", lambda token: user)
    monkeypatch.setattr(client.app, "_umbrel_get", umbrel)
    monkeypatch.delenv("LIBRARY_EMAILS", raising=False)
    if allowed is not None:
        monkeypatch.setenv("LIBRARY_EMAILS", allowed)

    headers = {"Authorization": "Bearer token", "X-Firebase-AppCheck": "token"}
    got, body = client("GET", "/api/library", headers=headers)
    assert got == status
    assert ("clips" in body) == (status == 200)
    assert bool(asked) == (status == 200)
    # Uploading needs these, so they stay open to everyone signed in.
    assert client("GET", "/api/health", headers=headers)[0] == 200


def test_library_failures_are_reported(client, monkeypatch, caplog):
    def down(*args, **kwargs):
        raise requests.exceptions.ConnectionError("umbrel is down")

    monkeypatch.setattr(client.app._umbrel, "request", down)
    with caplog.at_level(logging.ERROR):
        assert client("GET", "/api/library")[0] == 502
    assert "umbrel is down" in caplog.text

    monkeypatch.delenv("PLAYBACK_KEY")
    assert client("GET", "/api/library")[0] == 503


def test_slow_umbrel_does_not_hold_up_playback(client, monkeypatch):
    def slow(*args, **kwargs):
        time.sleep(1)
        raise requests.exceptions.Timeout

    monkeypatch.setattr(client.app._umbrel, "request", slow)
    uri = playback.link(KEY, "v", "a.mp4")

    async def go():
        http = client.app.app.test_client()
        waiting = [asyncio.create_task(http.get(p)) for p in ("/api/space", "/api/library", "/api/folders", "/api/config")]
        await asyncio.sleep(0.1)
        started = time.monotonic()
        response = await http.get("/internal/verify", headers={"X-Forwarded-Uri": uri})
        took = time.monotonic() - started
        await asyncio.gather(*waiting)
        return response.status_code, took

    status, took = asyncio.run(go())
    assert status == 204
    assert took < 0.5
