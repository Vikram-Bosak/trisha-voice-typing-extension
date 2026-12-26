"""
Trisha Voice Typing - Windows 11 Hybrid Auto-Paste Helper (v4.2.0)
Runs a local HTTP server on http://127.0.0.1:5678 that receives text from
Chrome (Extension / PWA / Web App), copies Unicode text (including Hindi)
to the Windows clipboard, and sends Ctrl+V via Win32 SendInput to the active window.
Zero external pip dependencies required.
"""

import ctypes
from ctypes import wintypes
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import queue
import threading
import time

HOST = "127.0.0.1"
PORT = 5678
VERSION = "4.2.0"

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
INPUT_KEYBOARD = 1
VK_CONTROL = 0x11
VK_V = 0x56
KEYEVENTF_KEYUP = 0x0002

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

# Explicit 64-bit safe argtypes / restypes
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = ctypes.c_void_p

kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
kernel32.GlobalFree.restype = ctypes.c_void_p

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

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("ki", KEYBDINPUT),
        ("mi", MOUSEINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("union", INPUT_UNION),
    ]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT

ui_events: "queue.Queue[str]" = queue.Queue()


def set_clipboard_text(text: str) -> None:
    """Copy UTF-16LE text to the Windows clipboard safely."""
    data = text.encode("utf-16-le") + b"\x00\x00"
    h_global = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h_global:
        raise ctypes.WinError(ctypes.get_last_error())

    ptr = kernel32.GlobalLock(h_global)
    if not ptr:
        kernel32.GlobalFree(h_global)
        raise ctypes.WinError(ctypes.get_last_error())

    try:
        ctypes.memmove(ptr, data, len(data))
    finally:
        kernel32.GlobalUnlock(h_global)

    # Retry briefly in case another app holds the clipboard lock
    opened = False
    for _ in range(15):
        if user32.OpenClipboard(None):
            opened = True
            break
        time.sleep(0.02)

    if not opened:
        kernel32.GlobalFree(h_global)
        raise RuntimeError("Could not open Windows clipboard")

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, h_global):
            kernel32.GlobalFree(h_global)
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        user32.CloseClipboard()


def _key_input(vk: int, flags: int = 0) -> INPUT:
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    inp.union.ki = KEYBDINPUT(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)
    return inp


def send_ctrl_v() -> None:
    """Simulate Ctrl+V keystroke in the currently focused Windows window via SendInput."""
    time.sleep(0.04)
    seq = (INPUT * 4)(
        _key_input(VK_CONTROL, 0),
        _key_input(VK_V, 0),
        _key_input(VK_V, KEYEVENTF_KEYUP),
        _key_input(VK_CONTROL, KEYEVENTF_KEYUP),
    )
    sent = user32.SendInput(4, seq, ctypes.sizeof(INPUT))
    if sent != 4:
        # Fallback to keybd_event if SendInput is partially blocked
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
            preview = text.strip().replace("\n", " ")[:60]
            ui_events.put(f"Pasted: {preview}")
            self._send_json(200, {"ok": True})
        except Exception as exc:
            ui_events.put(f"Error: {exc}")
            self._send_json(500, {"ok": False, "error": str(exc)})

    def log_message(self, format: str, *args) -> None:
        return


def run_with_ui(server: HTTPServer) -> None:
    import tkinter as tk

    threading.Thread(target=server.serve_forever, daemon=True).start()

    root = tk.Tk()
    root.title(f"Trisha Windows Helper v{VERSION}")
    root.geometry("420x185")
    root.resizable(False, False)
    root.configure(bg="#0f172a")

    tk.Label(
        root,
        text="Trisha Windows 11 Helper — Running ✓",
        font=("Segoe UI", 12, "bold"),
        fg="#6ee7b7",
        bg="#0f172a",
    ).pack(pady=(14, 4))

    tk.Label(
        root,
        text=f"Listening on http://{HOST}:{PORT}\nKeep this open (you can minimize it) to voice-type in ANY Windows app.",
        font=("Segoe UI", 9),
        fg="#cbd5e1",
        bg="#0f172a",
        justify="center",
    ).pack(pady=(0, 8))

    status_var = tk.StringVar(value="Waiting for voice input from Chrome / PWA...")
    tk.Label(
        root,
        textvariable=status_var,
        font=("Segoe UI", 9),
        fg="#93c5fd",
        bg="#1e293b",
        width=48,
        pady=6,
    ).pack(padx=14, pady=(0, 10))

    btn_frame = tk.Frame(root, bg="#0f172a")
    btn_frame.pack()

    tk.Button(
        btn_frame,
        text="Minimize",
        command=root.iconify,
        bg="#2563eb",
        fg="white",
        relief="flat",
        padx=14,
        pady=4,
    ).pack(side="left", padx=6)

    def stop_app() -> None:
        server.shutdown()
        server.server_close()
        root.destroy()

    tk.Button(
        btn_frame,
        text="Stop Helper",
        command=stop_app,
        bg="#dc2626",
        fg="white",
        relief="flat",
        padx=14,
        pady=4,
    ).pack(side="left", padx=6)

    def poll_events() -> None:
        try:
            while True:
                msg = ui_events.get_nowait()
                status_var.set(msg)
        except queue.Empty:
            pass
        root.after(200, poll_events)

    root.protocol("WM_DELETE_WINDOW", stop_app)
    root.after(200, poll_events)
    root.mainloop()


def main() -> None:
    try:
        server = HTTPServer((HOST, PORT), HelperHandler)
    except OSError as exc:
        try:
            import tkinter as tk
            from tkinter import messagebox

            r = tk.Tk()
            r.withdraw()
            messagebox.showinfo(
                f"Trisha Windows Helper v{VERSION}",
                f"Trisha Windows Helper is already running on http://{HOST}:{PORT}\n\n({exc})",
            )
            r.destroy()
        except Exception:
            print(f"Already running or port {PORT} busy: {exc}")
        return

    try:
        run_with_ui(server)
    except Exception:
        print(f"Trisha Windows Helper running on http://{HOST}:{PORT}")
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            server.server_close()


if __name__ == "__main__":
    main()
