#!/usr/bin/env python3
"""RIDGELINE local dev server.

Serves this folder over HTTP using only the Python standard library.

    python3 server.py                # http://localhost:8000 and open a browser
    python3 server.py --port 9000    # pick another port
    python3 server.py --no-open      # don't launch a browser (CI / Termux)
    python3 server.py --host 0.0.0.0 # also allow phones on the same Wi-Fi

Why not `python3 -m http.server`? This adds correct MIME types for ES modules and
web manifests, sends no-cache headers while developing, and is threaded so the
browser can fetch all modules, fonts and Three.js in parallel.
"""
from __future__ import annotations

import argparse
import functools
import http.server
import socket
import sys
import threading
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_PORT = 8000


class Handler(http.server.SimpleHTTPRequestHandler):
    """Static handler with web-friendly MIME types and dev cache headers."""

    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".webmanifest": "application/manifest+json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".woff2": "font/woff2",
        ".wasm": "application/wasm",
        ".glb": "model/gltf-binary",
        ".gltf": "model/gltf+json",
        ".bin": "application/octet-stream",
        ".ktx2": "image/ktx2",
        ".txt": "text/plain; charset=utf-8",
        ".md": "text/markdown; charset=utf-8",
        ".map": "application/json; charset=utf-8",
        ".ico": "image/x-icon",
    }

    def end_headers(self) -> None:
        # Development server: always revalidate so edits show up immediately.
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        super().end_headers()

    def log_message(self, format: str, *args) -> None:  # noqa: A002 - stdlib signature
        # Keep the console tidy: method, path, status only.
        sys.stdout.write(f"  {self.command:<4} {self.path}  ->  {args[1] if len(args) > 1 else ''}\n")
        sys.stdout.flush()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def local_ip() -> str | None:
    """Best-effort LAN address so phones on the same network can join."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))  # TEST-NET address, no packets are sent
            return sock.getsockname()[0]
    except OSError:
        return None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Serve the RIDGELINE 3D bike game locally.")
    parser.add_argument("--port", "-p", type=int, default=DEFAULT_PORT, help=f"port to listen on (default {DEFAULT_PORT})")
    parser.add_argument("--host", default="127.0.0.1", help="interface to bind (use 0.0.0.0 to test from a phone)")
    parser.add_argument("--no-open", action="store_true", help="do not open a web browser automatically")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    index = ROOT / "index.html"
    if not index.is_file():
        print(f"error: index.html was not found next to server.py ({ROOT})", file=sys.stderr)
        return 1

    handler = functools.partial(Handler, directory=str(ROOT))
    try:
        httpd = Server((args.host, args.port), handler)
    except OSError as error:
        print(f"error: could not listen on {args.host}:{args.port} ({error})", file=sys.stderr)
        print("       Is the port already in use? Try:  python3 server.py --port 8080", file=sys.stderr)
        return 1

    port = httpd.server_address[1]
    display_host = "localhost" if args.host in ("127.0.0.1", "0.0.0.0", "::") else args.host
    url = f"http://{display_host}:{port}/"

    print()
    print("  RIDGELINE — 3D downhill bike game")
    print(f"  Serving {ROOT}")
    print(f"  Local:   {url}")
    if args.host == "0.0.0.0":
        ip = local_ip()
        if ip:
            print(f"  Network: http://{ip}:{port}/   (open this on your phone)")
    print("  Press Ctrl+C to stop.")
    print()

    if not args.no_open:
        threading.Timer(0.35, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopped. Ride again soon.")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
