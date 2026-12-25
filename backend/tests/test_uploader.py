"""Correcting who uploaded a clip. The Umbrel does the work; this only passes it on."""

import asyncio
from types import SimpleNamespace

import pytest
import requests


@pytest.fixture
def change(monkeypatch):
    """Send a change; `umbrel` is the status it answers with, or an exception."""
    monkeypatch.setenv("IS_DEV", "true")
    import app

    monkeypatch.setattr(app, "DEV_AUTH_BYPASS", False)
    monkeypatch.setattr(app.app_check, "verify_token", lambda token: {})
    monkeypatch.setenv("LIBRARY_EMAILS", "me@example.com")

    def send(json, umbrel=204, email="me@example.com"):
        sent = []

        def request(method, url, headers, timeout, json=None):
            sent.append((method, url.partition("/api/")[2], headers["Authorization"], json))
            if isinstance(umbrel, Exception):
                raise umbrel
            response = requests.Response()
            response.status_code = umbrel
            return response

        user = {"email": email, "email_verified": True}
        monkeypatch.setattr(app, "auth", SimpleNamespace(verify_id_token=lambda token: user))
        monkeypatch.setattr(app.requests, "request", request)

        async def go():
            headers = {"Authorization": "Bearer mine", "X-Firebase-AppCheck": "x"}
            response = await app.app.test_client().put("/api/uploader", json=json, headers=headers)
            return response.status_code

        return asyncio.run(go()), sent

    return send


def test_a_change_reaches_the_umbrel_as_the_same_user(change):
    body = {"path": "Games/a #1?.mp4", "uploader": "Ada", "extra": 1}
    status, sent = change(body)
    assert status == 204
    assert sent == [("PUT", "uploader", "Bearer mine", {"path": "Games/a #1?.mp4", "uploader": "Ada"})]


def test_accounts_without_the_library_cannot_change_it(change):
    assert change({"path": "a.mp4", "uploader": "Ada"}, email="guest@example.com") == (403, [])


@pytest.mark.parametrize(
    "umbrel, expected", [(404, 404), (400, 502), (500, 502), (requests.ConnectionError(), 502)]
)
def test_failures_are_passed_on(change, umbrel, expected):
    assert change({"path": "a.mp4", "uploader": None}, umbrel)[0] == expected


def test_nonsense_is_refused(change):
    assert change(["a.mp4"]) == (400, [])
