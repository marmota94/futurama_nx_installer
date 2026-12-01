#!/usr/bin/env python3
"""Serve the installer locally for testing. Service workers need HTTPS or localhost, so open it at
http://localhost:<port>/ (not at the machine's network address).

  python serve.py [port] [folder]        e.g. python serve.py 8193 .
"""

import functools
import http.server
import sys
from pathlib import Path


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".nro": "application/octet-stream",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


def make_server(folder, port: int, quiet: bool = False) -> http.server.ThreadingHTTPServer:
    handler = functools.partial(QuietHandler if quiet else Handler, directory=str(folder))
    return http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8193
    folder = Path(sys.argv[2] if len(sys.argv) > 2 else Path(__file__).resolve().parent).resolve()
    httpd = make_server(folder, port)
    print(f"Serving {folder} at http://localhost:{port}/ (Ctrl+C to stop)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
