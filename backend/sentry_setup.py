import logging
import os

import sentry_sdk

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
        "integrations": [integration],
        "send_default_pii": True,
        "before_send": scrub_event,
        "traces_sample_rate": traces_sample_rate(),
    }
    sentry_sdk.init(**{**options, **overrides})
