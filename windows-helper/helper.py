"""
Trisha Voice Typing - Windows 11 Hybrid Auto-Paste Helper (v4.2.0)
Runs a local HTTP server on http://127.0.0.1:5678 that receives text from
Chrome (Extension / PWA / Web App) and pastes Unicode text (including Hindi)
into ANY active Windows 11 application.

Reliable paste techniques adapted from cjpais/handy:
- Clipboard snapshot + sequence-number-guarded restore (does not clobber user clipboard)
- Windows 11 Clipboard History / Cloud Clipboard opt-out markers
- SendInput Ctrl+V with 80ms modifier hold (works in Electron, Word, WhatsApp, UWP, etc.)
- Optional direct KEYEVENTF_UNICODE typing & Shift+Insert support
- Zero external pip dependencies required.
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
VK_SHIFT = 0x10
VK_CONTROL = 0x11
VK_INSERT = 0x2D
VK_V = 0x56
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
MAPVK_VK_TO_VSC = 0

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

user32.GetClipboardData.argtypes = [wintypes.UINT]
user32.GetClipboardData.restype = ctypes.c_void_p

user32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
user32.SetClipboardData.restype = ctypes.c_void_p

user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wintypes.BOOL

user32.GetClipboardSequenceNumber.argtypes = []
user32.GetClipboardSequenceNumber.restype = wintypes.DWORD

user32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
user32.RegisterClipboardFormatW.restype = wintypes.UINT

user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wintypes.HWND

user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int

user32.MapVirtualKeyW.argtypes = [wintypes.UINT, wintypes.UINT]
user32.MapVirtualKeyW.restype = wintypes.UINT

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
paste_lock = threading.Lock()


def get_foreground_title() -> str:
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return "Active Window"
    buf = ctypes.create_unicode_buffer(256)
    length = user32.GetWindowTextW(hwnd, buf, 256)
    return buf.value[:length].strip() or "Active Window"


def _open_clipboard_retry() -> bool:
    for _ in range(15):
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.02)
    return False


def _set_dword_format(name: str, value: int) -> None:
    fmt = user32.RegisterClipboardFormatW(name)
    if not fmt:
        return
    h_global = kernel32.GlobalAlloc(GMEM_MOVEABLE, 4)
    if not h_global:
        return
    ptr = kernel32.GlobalLock(h_global)
    if not ptr:
        kernel32.GlobalFree(h_global)
        return
    try:
        ctypes.cast(ptr, ctypes.POINTER(wintypes.DWORD))[0] = value
    finally:
        kernel32.GlobalUnlock(h_global)
    if not user32.SetClipboardData(fmt, h_global):
        kernel32.GlobalFree(h_global)


def _write_unicode_to_open_clipboard(text: str) -> None:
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

    if not user32.SetClipboardData(CF_UNICODETEXT, h_global):
        kernel32.GlobalFree(h_global)
        raise ctypes.WinError(ctypes.get_last_error())


def get_clipboard_text() -> str | None:
    if not _open_clipboard_retry():
        return None
    try:
        handle = user32.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return None
        ptr = kernel32.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(handle)
    finally:
        user32.CloseClipboard()


def set_clipboard_text(text: str, opt_out_history: bool = True) -> int:
    """Copy UTF-16LE text to Windows clipboard; returns clipboard sequence number."""
    if not _open_clipboard_retry():
        raise RuntimeError("Could not open Windows clipboard")

    try:
        user32.EmptyClipboard()
        if opt_out_history:
            _set_dword_format("ExcludeClipboardContentFromMonitorProcessing", 1)
            _set_dword_format("CanIncludeInClipboardHistory", 0)
            _set_dword_format("CanUploadToCloudClipboard", 0)
        _write_unicode_to_open_clipboard(text)
    finally:
        user32.CloseClipboard()

    return int(user32.GetClipboardSequenceNumber())


def _vk_input(vk: int, flags: int = 0) -> INPUT:
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    scan = user32.MapVirtualKeyW(vk, MAPVK_VK_TO_VSC)
    inp.union.ki = KEYBDINPUT(wVk=vk, wScan=scan, dwFlags=flags, time=0, dwExtraInfo=0)
    return inp


def _send_chord(mod_vk: int, key_vk: int, hold_sec: float = 0.08) -> None:
    """Send modifier+key with Handy-style modifier hold so polling apps see the modifier."""
    down_and_click = (INPUT * 3)(
        _vk_input(mod_vk, 0),
        _vk_input(key_vk, 0),
        _vk_input(key_vk, KEYEVENTF_KEYUP),
    )
    user32.SendInput(3, down_and_click, ctypes.sizeof(INPUT))
    time.sleep(hold_sec)
    rel = (INPUT * 1)(_vk_input(mod_vk, KEYEVENTF_KEYUP))
    user32.SendInput(1, rel, ctypes.sizeof(INPUT))


def send_direct_unicode(text: str) -> None:
    """Type Unicode text directly via KEYEVENTF_UNICODE (works even when Ctrl+V is blocked)."""
    utf16 = text.encode("utf-16-le")
    units = [int.from_bytes(utf16[i:i + 2], "little") for i in range(0, len(utf16), 2)]
    events = []
    for code_unit in units:
        down = INPUT()
        down.type = INPUT_KEYBOARD
        down.union.ki = KEYBDINPUT(wVk=0, wScan=code_unit, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)
        up = INPUT()
        up.type = INPUT_KEYBOARD
        up.union.ki = KEYBDINPUT(
            wVk=0,
            wScan=code_unit,
            dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
            time=0,
            dwExtraInfo=0,
        )
        events.extend((down, up))

    if events:
        arr = (INPUT * len(events))(*events)
        user32.SendInput(len(events), arr, ctypes.sizeof(INPUT))


def paste_text(
    text: str,
    auto_paste: bool = True,
    paste_method: str = "ctrl_v",
    restore_clipboard: bool = True,
) -> str:
    """Paste text into the currently focused Windows window and return its title."""
    with paste_lock:
        target_title = get_foreground_title()

        if auto_paste and paste_method == "direct":
            send_direct_unicode(text)
            return target_title

        saved_text = get_clipboard_text() if (auto_paste and restore_clipboard) else None
        seq = set_clipboard_text(text, opt_out_history=auto_paste)

        if auto_paste:
            time.sleep(0.03)
            if paste_method == "shift_insert":
                _send_chord(VK_SHIFT, VK_INSERT, hold_sec=0.08)
            else:
                _send_chord(VK_CONTROL, VK_V, hold_sec=0.08)

            if restore_clipboard and saved_text is not None:
                time.sleep(0.18)
                if int(user32.GetClipboardSequenceNumber()) == seq:
                    try:
                        set_clipboard_text(saved_text, opt_out_history=False)
                    except Exception:
                        pass

        return target_title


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
            paste_method = str(data.get("pasteMethod", "ctrl_v"))
            restore_clipboard = bool(data.get("restoreClipboard", True))
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if not text:
            self._send_json(400, {"ok": False, "error": "Empty text"})
            return

        try:
            target = paste_text(
                text,
                auto_paste=auto_paste,
                paste_method=paste_method,
                restore_clipboard=restore_clipboard,
            )
            preview = text.strip().replace("\n", " ")[:48]
            ui_events.put(f"[{target[:24]}] {preview}")
            self._send_json(200, {"ok": True, "target": target})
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
    root.geometry("440x195")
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
        text=f"Listening on http://{HOST}:{PORT}\nMinimize this window and click ANY Windows app to voice-type.",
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
        width=52,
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
