"""
Trisha Voice Typing - Windows 11 Hybrid Auto-Paste Helper
Runs a local HTTP server on http://127.0.0.1:5678 that receives text from
Chrome (PWA / Web App / Extension), copies Unicode text (including Hindi)
to the Windows clipboard, and sends Ctrl+V to the active window.
Zero external pip dependencies required.
"""

import ctypes
from ctypes import wintypes
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import time

HOST = "127.0.0.1"
PORT = 5678
VERSION = "4.2.0"

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
VK_CONTROL = 0x11
VK_V = 0x56
KEYEVENTF_KEYUP = 0x0002

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

# Explicit 64-bit safe argtypes / restypes
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = ctypes.c_void_p

kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
kernel32.GlobalLock.restype = ctypes.c_void_p

kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
kernel32.GlobalUnlock.restype = wintypes.BOOL

user32.OpenClipboard.argtypes = [wintypes.HWND]
user32.OpenClipboard.restype = wintypes.BOOL

user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = wintypes.BOOL

user32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
user32.SetClipboardData.restype = ctypes.c_void_p

user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wintypes.BOOL


def set_clipboard_text(text: str) -> None:
    """Copy UTF-16LE text to the Windows clipboard safely."""
    data = text.encode("utf-16-le") + b"\x00\x00"
    h_global = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h_global:
        raise ctypes.WinError(ctypes.get_last_error())

    ptr = kernel32.GlobalLock(h_global)
    if not ptr:
        raise ctypes.WinError(ctypes.get_last_error())

    try:
        ctypes.memmove(ptr, data, len(data))
    finally:
        kernel32.GlobalUnlock(h_global)

    # Retry briefly in case another app holds the clipboard lock
    opened = False
    for _ in range(10):
        if user32.OpenClipboard(None):
            opened = True
            break
        time.sleep(0.02)

    if not opened:
        raise RuntimeError("Could not open Windows clipboard")

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, h_global):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        user32.CloseClipboard()


def send_ctrl_v() -> None:
    """Simulate Ctrl+V keystroke in the currently focused Windows window."""
    time.sleep(0.03)
    user32.keybd_event(VK_CONTROL, 0, 0, 0)
    user32.keybd_event(VK_V, 0, 0, 0)
    time.sleep(0.02)
    user32.keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0)
    user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)


class HelperHandler(BaseHTTPRequestHandler):
    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        # Required by Chrome when HTTPS GitHub Pages calls http://127.0.0.1
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/ping":
            self._send_json(200, {"ok": True, "service": "TrishaVoiceHelper", "version": VERSION})
        else:
            self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/paste":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return

        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            text = data.get("text", "")
            auto_paste = bool(data.get("autoPaste", True))
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if not text:
            self._send_json(400, {"ok": False, "error": "Empty text"})
            return

        try:
            set_clipboard_text(text)
            if auto_paste:
                send_ctrl_v()
            self._send_json(200, {"ok": True})
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})

    def log_message(self, format: str, *args) -> None:
        # Keep console output clean
        return


def main() -> None:
    server = HTTPServer((HOST, PORT), HelperHandler)
    print(f"Trisha Windows Helper running on http://{HOST}:{PORT}")
    print("Keep this window open (or build .exe). Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
        server.server_close()


if __name__ == "__main__":
    main()
