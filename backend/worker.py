import os
import sys
import logging
from sentry_sdk.integrations.rq import RqIntegration
from redis import Redis
from rq import Worker, Queue

from sentry_setup import init_sentry

logging.basicConfig(
    level=logging.DEBUG if os.environ.get('IS_DEV', 'false').lower() == 'true' else logging.INFO,
    format='%(asctime)s - %(process)d - %(name)s - %(levelname)s - %(message)s'
)

dsn = os.environ.get("SENTRY_RQ_DSN", "").strip()
if dsn:
    init_sentry(dsn, RqIntegration())

if __name__ == "__main__":
    queues = sys.argv[1:] or ["default"]
    conn = Redis(password=os.environ.get("REDIS_PASSWORD") or None)  # matches start.sh --requirepass
    worker = Worker([Queue(q, connection=conn) for q in queues], connection=conn)
    worker.work(with_scheduler=True)  # needed for delayed retries
