import logging
import os
import re

import sentry_sdk
from sentry_sdk.integrations.logging import LoggingIntegration

from fileutils import scrub_event

logger = logging.getLogger(__name__)


def traces_sample_rate() -> float:
    sample_rate = os.environ.get("SENTRY_TRACES_SAMPLE_RATE", "").strip()
    if not sample_rate:
        return 1.0
    try:
        return float(sample_rate)
    except ValueError:
        logger.warning(
            "Invalid SENTRY_TRACES_SAMPLE_RATE=%r; defaulting to 1.0", sample_rate
        )
        return 1.0


def init_sentry(dsn, integration, **overrides):
    options = {
        "dsn": dsn,
        "environment": os.environ.get("SENTRY_ENVIRONMENT"),
        "integrations": [
            integration,
            # level=None keeps INFO logs out of Sentry; errors still become events
            LoggingIntegration(level=None, event_level=logging.ERROR),
        ],
        "data_collection": {
            "stack_frame_variables": {"mode": "denylist"},
            # Redis command text carries RQ job meta
            "database_query_data": False,
        },
        "before_send": scrub_event,
        # Streamed spans bypass before_send
        "before_send_span": scrub_event,
        "traces_sample_rate": traces_sample_rate(),
        # Caddy asks /internal/verify about every range request a player makes
        "ignore_spans": [re.compile(r"(https?://[^/]+)?/(internal/verify|health)(\?.*)?")],
    }
    sentry_sdk.init(**{**options, **overrides})
