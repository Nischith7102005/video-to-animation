#!/usr/bin/env python3
"""Python (standard library only) alternative to server.mjs.

    python3 server/serve.py [--port 8080] [--host 127.0.0.1] [--no-open]
"""
import argparse
import base64
import errno
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import threading
import webbrowser
from functools import lru_cache
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PUBLIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public")


def content_security_policy():
    # Nothing can be sent to any other server. 'unsafe-eval' is needed by the
    # decoder for KTX2-compressed model textures and does not change that.
    with open(os.path.join(PUBLIC, "index.html"), encoding="utf-8") as fh:
        match = re.search(r'<script type="importmap">([\s\S]*?)</script>', fh.read())
    import_map = match.group(1) if match else ""
    digest = base64.b64encode(hashlib.sha256(import_map.encode()).digest()).decode()
    return "; ".join([
        "default-src 'self'",
        f"script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' 'sha256-{digest}'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "media-src 'self' blob: data:",
        "connect-src 'self' blob: data:",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
    ])


def run(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=5, check=True).stdout
    except Exception:  # missing tool / timeout: detection is best effort
        return ""


def detect_gpus():
    out = run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
    if out.strip():
        gpus = []
        for line in out.strip().splitlines():
            name, mem = [s.strip() for s in line.split(",")][:2]
            gpus.append({"name": name, "vramMB": int(mem) if mem.isdigit() else None})
        return gpus
    try:
        if sys.platform == "win32":
            out = run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                       "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress"])
            data = json.loads(out or "[]")
            data = data if isinstance(data, list) else [data]
            return [{"name": g.get("Name"), "vramMB": round(g["AdapterRAM"] / 1048576) if g.get("AdapterRAM") else None}
                    for g in data]
        if sys.platform == "darwin":
            data = json.loads(run(["system_profiler", "SPDisplaysDataType", "-json"]) or "{}")
            return [{"name": g.get("sppci_model") or g.get("_name"), "vramMB": None}
                    for g in data.get("SPDisplaysDataType", [])]
        return [{"name": re.sub(r"^.*?: ", "", line), "vramMB": None}
                for line in run(["lspci"]).splitlines()
                if re.search(r"VGA|3D controller|Display controller", line)]
    except Exception:
        return []


def total_ram_gb():
    try:
        if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
            return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2 ** 30, 1)
        if sys.platform == "win32":
            out = run(["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory"])
            return round(int(out.strip()) / 2 ** 30, 1)
    except Exception:
        pass
    return None


@lru_cache(maxsize=None)
def system_info():
    return {
        "platform": f"{platform.system()} {platform.release()} ({platform.machine()})",
        "cpu": platform.processor() or platform.machine(),
        "cores": os.cpu_count(),
        "ramGB": total_ram_gb(),
        "gpus": detect_gpus(),
    }


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".wasm": "application/wasm",
        ".task": "application/octet-stream",
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
    }
    csp = ""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC, **kwargs)

    def end_headers(self):
        self.send_header("Content-Security-Policy", self.csp)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if not self.path.startswith("/vendor/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self):
        if self.path.split("?")[0] == "/api/system":
            body = json.dumps(system_info()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def list_directory(self, path):  # never list directories
        self.send_error(404, "Not found")
        return None

    def log_message(self, fmt, *args):  # keep the console quiet
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(fmt, *args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8080)))
    parser.add_argument("--no-open", action="store_true", default=bool(os.environ.get("NO_OPEN")))
    args = parser.parse_args()
    Handler.csp = content_security_policy()

    for port in range(args.port, args.port + 21):
        try:
            server = ThreadingHTTPServer((args.host, port), Handler)
            break
        except OSError as exc:
            if exc.errno not in (errno.EADDRINUSE, getattr(errno, "WSAEADDRINUSE", -1)):
                raise
    else:
        sys.exit("no free port found")

    host = "localhost" if args.host in ("0.0.0.0", "127.0.0.1") else args.host
    url = f"http://{host}:{port}"
    print(f"\n  Video-to-Animation is running at  {url}\n  (everything stays on this computer - press Ctrl+C to stop)\n")
    if not args.no_open:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
