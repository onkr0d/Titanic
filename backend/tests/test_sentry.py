import json
import logging

import pytest
import sentry_sdk
from sentry_sdk.integrations.quart import QuartIntegration
from sentry_sdk.integrations.rq import RqIntegration
from sentry_sdk.transport import Transport

from sentry_setup import init_sentry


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
