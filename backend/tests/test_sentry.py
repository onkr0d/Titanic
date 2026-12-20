import json
import logging

import pytest
import sentry_sdk
from redis import ConnectionError, Redis
from redis.backoff import NoBackoff
from redis.retry import Retry
from sentry_sdk.integrations.quart import QuartIntegration
from sentry_sdk.integrations.rq import RqIntegration
from sentry_sdk.transport import Transport

from sentry_setup import init_sentry

CANARY = "canary-value"


@pytest.fixture(params=[QuartIntegration, RqIntegration])
def sent(request):
    """Run the real init against an in-memory transport; return what it would send."""
    items = []

    class MemoryTransport(Transport):
        def capture_envelope(self, envelope):
            for item in envelope.items:
                items.append((item.type, json.loads(item.payload.get_bytes())))

    init_sentry("http://test@127.0.0.1:9/1", request.param(), transport=MemoryTransport)
    yield items
    sentry_sdk.get_client().close()
    sentry_sdk.get_global_scope().set_client(None)


def test_logged_errors_become_events(sent):
    logging.getLogger("app").error("disk is on fire")
    sentry_sdk.flush()
    assert [kind for kind, _ in sent] == ["event"]
    assert "disk is on fire" in json.dumps(sent)


def test_info_logs_are_not_sent(sent):
    logging.getLogger("app").info("routine")
    sentry_sdk.flush()
    assert sent == []


def test_secrets_stay_out_of_errors(sent):
    def fail():
        auth_header = app_check_token = CANARY  # noqa: F841
        job_meta = {"refresh_token": CANARY}  # noqa: F841
        url = f"https://example.com/v1?key={CANARY}"  # noqa: F841
        raise RuntimeError(f"GET https://example.com/v1?a=1&key={CANARY} failed")

    try:
        fail()
    except RuntimeError:
        logging.getLogger("app").exception(f"Authorization was Bearer {CANARY}")
    sentry_sdk.flush()
    assert "job_meta" in json.dumps(sent)
    assert CANARY not in json.dumps(sent)


def test_secrets_stay_out_of_spans(sent):
    with sentry_sdk.start_span(
        name="upload",
        attributes={
            "http.request.header.x-firebase-appcheck": CANARY,
            "url.full": f"https://example.com/v1?key={CANARY}",
        },
    ):
        pass
    sentry_sdk.flush()
    assert "url.full" in json.dumps(sent)
    assert CANARY not in json.dumps(sent)


def test_secrets_stay_out_of_redis_commands(sent):
    # RQ stores job meta as HSET arguments
    with sentry_sdk.start_span(name="upload"):
        try:
            Redis(port=9, retry=Retry(NoBackoff(), 0)).hset("rq:job:1", mapping={"meta": f"refresh_token {CANARY}"})
        except ConnectionError:
            logging.getLogger("app").error("enqueue failed")
    sentry_sdk.flush()
    assert "enqueue failed" in json.dumps(sent)
    assert CANARY not in json.dumps(sent)


def test_playback_secrets_are_scrubbed(sent):
    logging.getLogger("app").error(
        f"GET http://umbrel:3029/v/a.mp4?exp=1&sig={CANARY}&dl=1 with Signed 1:{CANARY}"
    )
    sentry_sdk.flush()
    assert "a.mp4" in json.dumps(sent)
    assert CANARY not in json.dumps(sent)


@pytest.mark.parametrize(
    "name, kept",
    [
        ("http://localhost:5000/internal/verify", False),
        ("http://localhost:5000/health", False),
        ("http://localhost:5000/api/library", True),
        ("http://localhost:5000/api/health", True),
    ],
)
def test_link_checks_are_not_traced(sent, name, kept):
    with sentry_sdk.start_span(name=name):
        pass
    sentry_sdk.flush()
    assert bool(sent) is kept
