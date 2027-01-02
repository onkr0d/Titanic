"""The VPS keeps its connection to the Umbrel open between requests."""

import asyncio
import gzip
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


@pytest.fixture
def umbrel(monkeypatch):
    """A stand-in Umbrel. `connections` lists every one opened to it."""
    monkeypatch.setenv("IS_DEV", "true")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            self.server.connections.append(self)
            self.served = 0

        def do_GET(self):
            self.served += 1
            if self.served > self.server.requests_per_connection:
                self.close_connection = True  # hangs up without answering
                return
            body = gzip.compress(b'{"clips": []}')
            self.send_response(200)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server.connections = []
    server.requests_per_connection = 100
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("UMBREL_SERVER_URL", f"http://127.0.0.1:{server.server_port}")
    yield server
    server.shutdown()
    server.server_close()


def get_twice():
    import app

    async def go():
        async with app.app.test_request_context("/", headers={"Authorization": "Bearer mine"}):
            return [await app._umbrel_get("/api/library", timeout=5) for _ in range(2)]

    return asyncio.run(go())


def test_requests_share_a_connection(umbrel):
    assert get_twice() == [{"clips": []}] * 2
    assert len(umbrel.connections) == 1


def test_a_dead_connection_is_replaced(umbrel):
    umbrel.requests_per_connection = 1
    assert get_twice() == [{"clips": []}] * 2
    assert len(umbrel.connections) == 2
