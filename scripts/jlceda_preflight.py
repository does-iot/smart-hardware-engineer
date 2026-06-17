#!/usr/bin/env python3
"""Prepare JLCEDA for MCP use.

Default mode is dry-run. Use --execute only after the user has allowed local
app interaction. In execute mode the script starts from a clean JLCEDA GUI
state by terminating an existing LCEDA-Pro process before opening a new one,
unless --keep-existing is supplied. When --keep-existing is supplied and a
process is already running, the script must not open a second app instance.
"""

from __future__ import annotations

import argparse
import base64
import glob
import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request
import urllib.parse
from pathlib import Path
from typing import Any


DEFAULT_APP = Path("/Applications/嘉立创EDA(专业版).app")
DEFAULT_STATUS_DIR = Path("/Users/apple/.codex/jlceda-mcp-hub")
DEFAULT_CONFIG = Path("/Users/apple/.codex/jlceda-hardware-dev/config.json")

# Chromium/Electron runtime flags. The JLCEDA MCP bridge runs as a WebSocket
# client inside the app's renderer process; its heartbeat (1s) and server-idle
# watchdog (5s) are driven by renderer setInterval timers. By default Chromium
# throttles those timers and freezes the renderer whenever the window is
# occluded or not frontmost, which makes the bridge close with WebSocket code
# 1001 ("going away") or trip the hub heartbeat timeout the moment Codex takes
# a screenshot or focuses another app. These flags keep the renderer alive so
# the bridge stays connected in the background.
ANTI_THROTTLE_FLAGS = [
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
]


def load_config(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def newest_status(status_dir: Path) -> dict[str, Any] | None:
    files = [Path(p) for p in glob.glob(str(status_dir / "*status*.json"))]
    if not files:
        return None
    path = max(files, key=lambda item: item.stat().st_mtime)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        data = {}
    data["_path"] = str(path)
    data["_mtime"] = path.stat().st_mtime
    return data


def run_open(args: list[str], dry_run: bool) -> None:
    print("+ " + " ".join(args))
    if not dry_run:
        subprocess.run(args, check=False)


def run_osascript(script: str, dry_run: bool) -> subprocess.CompletedProcess[str] | None:
    print("+ osascript -e <script>")
    if dry_run:
        print(script)
        return None
    return subprocess.run(["osascript", "-e", script], text=True, capture_output=True, check=False)


def _collect_pgrep(args: list[str]) -> list[int]:
    result = subprocess.run(args, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        return []
    found: list[int] = []
    for line in result.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            pid = int(line)
        except ValueError:
            continue
        if pid != os.getpid():
            found.append(pid)
    return found


def find_process_pids(process_name: str, app_path: Path | None = None) -> list[int]:
    pids = _collect_pgrep(["pgrep", "-x", process_name])
    if pids:
        return sorted(set(pids))

    patterns: list[str] = []
    if app_path:
        patterns.extend([str(app_path), app_path.name, app_path.stem])
    patterns.extend(["LCEDA-Pro", "嘉立创EDA(专业版)", "/Applications/嘉立创EDA"])

    for pattern in patterns:
        pids.extend(_collect_pgrep(["pgrep", "-f", pattern]))
    return sorted(set(pids))


def terminate_existing_process(process_name: str, app_path: Path | None, dry_run: bool, timeout: float = 8.0) -> bool:
    pids = find_process_pids(process_name, app_path)
    if not pids:
        print(f"No existing {process_name} process found.")
        return True

    print(f"Existing {process_name} process(es): {', '.join(str(pid) for pid in pids)}")
    print(f"+ pkill -TERM -x {process_name}")
    if dry_run:
        print(f"Would wait up to {timeout:.0f}s, then use pkill -KILL -x {process_name} if needed.")
        return True

    subprocess.run(["pkill", "-TERM", "-x", process_name], check=False)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not find_process_pids(process_name, app_path):
            print(f"{process_name} terminated.")
            return True
        time.sleep(0.3)

    remaining = find_process_pids(process_name, app_path)
    if remaining:
        print(f"{process_name} still running after TERM: {', '.join(str(pid) for pid in remaining)}")
        print(f"+ pkill -KILL -x {process_name}")
        subprocess.run(["pkill", "-KILL", "-x", process_name], check=False)
        time.sleep(0.8)

    remaining = find_process_pids(process_name, app_path)
    if remaining:
        print(f"ERROR: could not terminate {process_name}: {', '.join(str(pid) for pid in remaining)}")
        return False
    print(f"{process_name} terminated after KILL.")
    return True


def front_window_bounds(process_name: str) -> tuple[float, float, float, float] | None:
    script = f'''
tell application "System Events"
  tell process "{process_name}"
    set frontmost to true
    delay 0.1
    set p to position of front window
    set s to size of front window
    return ((item 1 of p) as text) & "," & ((item 2 of p) as text) & "," & ((item 1 of s) as text) & "," & ((item 2 of s) as text)
  end tell
end tell
'''.strip()
    result = run_osascript(script, dry_run=False)
    if not result or result.returncode != 0:
        if result and result.stderr:
            print(result.stderr.strip())
        return None
    try:
        x, y, w, h = [float(part.strip()) for part in result.stdout.strip().split(",")]
        return x, y, w, h
    except Exception:
        print(f"Could not parse window bounds: {result.stdout.strip()}")
        return None


def swift_cgevent_double_click(x: float, y: float, dry_run: bool) -> bool:
    script = r'''
import CoreGraphics
import Foundation

let x = Double(CommandLine.arguments[1])!
let y = Double(CommandLine.arguments[2])!
let point = CGPoint(x: x, y: y)

func post(_ type: CGEventType, clickState: Int64) {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
        exit(2)
    }
    event.setIntegerValueField(.mouseEventClickState, value: clickState)
    event.post(tap: .cghidEventTap)
}

post(.leftMouseDown, clickState: 1)
post(.leftMouseUp, clickState: 1)
usleep(120_000)
post(.leftMouseDown, clickState: 2)
post(.leftMouseUp, clickState: 2)
'''.strip()
    print(f"+ swift CGEvent double-click at ({x:.1f}, {y:.1f})")
    if dry_run:
        return True
    result = subprocess.run(
        ["swift", "-", f"{x:.1f}", f"{y:.1f}"],
        input=script,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode == 0:
        return True
    if result.stderr:
        print(result.stderr.strip())
    return False


def osascript_double_click(x: float, y: float, dry_run: bool) -> bool:
    script = f'''
tell application "System Events"
  click at {{{x:.0f}, {y:.0f}}}
  delay 0.12
  click at {{{x:.0f}, {y:.0f}}}
end tell
'''.strip()
    result = run_osascript(script, dry_run=dry_run)
    return dry_run or bool(result and result.returncode == 0)


def _cdp_ws_send(sock: socket.socket, obj: dict[str, Any]) -> None:
    data = json.dumps(obj).encode("utf-8")
    header = bytearray([0x81])
    size = len(data)
    if size < 126:
        header.append(0x80 | size)
    elif size < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", size))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", size))
    mask = os.urandom(4)
    header.extend(mask)
    sock.sendall(header + bytes(byte ^ mask[index % 4] for index, byte in enumerate(data)))


def _cdp_ws_recv(sock: socket.socket) -> dict[str, Any]:
    head = sock.recv(2)
    if len(head) < 2:
        raise EOFError("CDP websocket closed")
    _, second = head
    size = second & 0x7F
    if size == 126:
        size = struct.unpack("!H", sock.recv(2))[0]
    elif size == 127:
        size = struct.unpack("!Q", sock.recv(8))[0]
    mask = sock.recv(4) if second & 0x80 else None
    chunks: list[bytes] = []
    remaining = size
    while remaining:
        chunk = sock.recv(remaining)
        if not chunk:
            raise EOFError("CDP websocket closed during payload")
        chunks.append(chunk)
        remaining -= len(chunk)
    payload = b"".join(chunks)
    if mask:
        payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return json.loads(payload.decode("utf-8"))


def _cdp_connect(port: int) -> socket.socket | None:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
            targets = json.loads(response.read().decode("utf-8"))
    except Exception as exc:
        print(f"CDP target list unavailable on port {port}: {exc}")
        return None
    page = next((target for target in targets if target.get("type") == "page" and target.get("webSocketDebuggerUrl")), None)
    if not page:
        print(f"No CDP page target found on port {port}.")
        return None
    parsed = urllib.parse.urlparse(page["webSocketDebuggerUrl"])
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    sock = socket.create_connection((parsed.hostname or "127.0.0.1", parsed.port or port), timeout=8)
    sock.settimeout(12)
    request = (
        f"GET {parsed.path} HTTP/1.1\r\n"
        f"Host: {parsed.hostname}:{parsed.port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    sock.sendall(request.encode("utf-8"))
    response = sock.recv(4096)
    if b"101" not in response.split(b"\r\n", 1)[0]:
        print(response.decode("utf-8", errors="ignore"))
        sock.close()
        return None
    return sock


def _cdp_call(sock: socket.socket, ident: int, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    _cdp_ws_send(sock, {"id": ident, "method": method, "params": params or {}})
    while True:
        message = _cdp_ws_recv(sock)
        if message.get("id") == ident:
            return message


def cdp_double_click_tree_text(port: int, document_text: str, dry_run: bool, wait_seconds: int = 30) -> bool:
    if not document_text:
        print("CDP activation needs --tree-document-text.")
        return False
    print(f"+ CDP double-click project-tree text {document_text!r} on port {port}")
    if dry_run:
        return True
    quoted = json.dumps(document_text)
    expression = f"""
(() => {{
  const text = {quoted};
  const els = Array.from(document.querySelectorAll('span, div, a, li'));
  const norm = (e) => ((e.innerText || e.textContent || '').trim());
  // 先精确匹配；找不到再用包含匹配（如 'P1' 命中 'P1.Schematic1'），取最短的命中
  let span = els.find((e) => norm(e) === text);
  if (!span) {{
    const cands = els.filter((e) => {{ const t = norm(e); return t && t.includes(text) && t.length < 60; }});
    cands.sort((a, b) => norm(a).length - norm(b).length);
    span = cands[0];
  }}
  const node = span && (span.closest('li') || span);
  if (!node) return {{ok:false, reason:'not found'}};
  const rect = node.getBoundingClientRect();
  return {{ok:true, x:rect.x + rect.width / 2, y:rect.y + rect.height / 2, w:rect.width, h:rect.height}};
}})()
""".strip()

    deadline = time.time() + max(0, wait_seconds)
    last_error = ""
    attempt = 0
    while time.time() <= deadline:
        attempt += 1
        sock = _cdp_connect(port)
        if not sock:
            last_error = "connect failed"
            time.sleep(1)
            continue
        try:
            if attempt > 1:
                print(f"CDP activation retry {attempt}.")
            value: dict[str, Any] = {}
            ident = 1
            while True:
                result = _cdp_call(sock, ident, "Runtime.evaluate", {"expression": expression, "returnByValue": True})
                ident += 1
                value = result.get("result", {}).get("result", {}).get("value") or {}
                if value.get("ok"):
                    break
                if time.time() >= deadline:
                    print(f"CDP could not locate tree text {document_text!r}: {value}")
                    return False
                time.sleep(1)
            x = float(value["x"])
            y = float(value["y"])
            for index, (event_type, click_count) in enumerate(
                [
                    ("mouseMoved", 0),
                    ("mousePressed", 1),
                    ("mouseReleased", 1),
                    ("mousePressed", 2),
                    ("mouseReleased", 2),
                ],
                start=ident,
            ):
                params: dict[str, Any] = {"type": event_type, "x": x, "y": y}
                if click_count:
                    params.update({"button": "left", "clickCount": click_count})
                response = _cdp_call(sock, index, "Input.dispatchMouseEvent", params)
                if response.get("error"):
                    print(f"CDP mouse event failed: {response['error']}")
                    return False
                time.sleep(0.12)
            time.sleep(1.2)
            return True
        except (OSError, EOFError, TimeoutError, json.JSONDecodeError) as exc:
            last_error = str(exc)
            print(f"CDP document activation transient error: {exc}")
            time.sleep(1)
        finally:
            sock.close()

    print(f"CDP document activation error after retries: {last_error}")
    return False


def activate_tree_document(
    process_name: str,
    click_x: float,
    click_y: float,
    absolute: bool,
    method: str,
    dry_run: bool,
    cdp_port: int,
    document_text: str,
    wait_tree_text: int,
) -> bool:
    if method in ("auto", "cdp") and document_text:
        if cdp_double_click_tree_text(cdp_port, document_text, dry_run, wait_tree_text):
            return True
        if method == "cdp":
            return False
        print("CDP document activation failed; falling back to coordinate double-click.")

    x = click_x
    y = click_y
    if not absolute:
        if dry_run:
            print(f"Would read JLCEDA front-window bounds and add relative click ({click_x:.1f}, {click_y:.1f}).")
            return True
        bounds = front_window_bounds(process_name)
        if not bounds:
            print("Could not read JLCEDA front-window bounds.")
            return False
        win_x, win_y, win_w, win_h = bounds
        print(f"JLCEDA front window: x={win_x:.0f} y={win_y:.0f} w={win_w:.0f} h={win_h:.0f}")
        x = win_x + click_x
        y = win_y + click_y

    print(f"Activating project-tree document by double-click at screen ({x:.1f}, {y:.1f})")
    if method in ("auto", "cgevent"):
        if swift_cgevent_double_click(x, y, dry_run):
            time.sleep(1.2)
            return True
        if method == "cgevent":
            return False
        print("CGEvent double-click failed; falling back to AppleScript click.")
    ok = osascript_double_click(x, y, dry_run)
    time.sleep(1.2)
    return ok


def wait_for_bridge(status_dir: Path, seconds: int, start_mtime: float | None) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        status = newest_status(status_dir)
        if status:
            fresh_enough = start_mtime is None or status.get("_mtime", 0) >= start_mtime
            if fresh_enough and status.get("runtimeStatus") == "running" and int(status.get("bridgeClientCount") or 0) > 0:
                print(f"Bridge connected: {status.get('_path')} bridgeClientCount={status.get('bridgeClientCount')}")
                return True
        time.sleep(1)
    print("Bridge did not report bridgeClientCount > 0 within the wait window.")
    return False


def wait_for_cdp(port: int, seconds: int) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                targets = json.loads(response.read().decode("utf-8"))
            if any(target.get("type") == "page" and target.get("webSocketDebuggerUrl") for target in targets):
                print(f"CDP ready on 127.0.0.1:{port}")
                return True
        except Exception:
            pass
        time.sleep(1)
    print(f"CDP did not become ready on 127.0.0.1:{port} within {seconds}s.")
    return False


def default_config() -> dict[str, Any]:
    sample_project = "/Users/apple/Documents/LCEDA-Pro/projects/square_wave_generator.eprj2"
    return {
        "app": str(DEFAULT_APP),
        "starter_project": sample_project if Path(sample_project).exists() else "",
        "preferred_document": "schematic",
        "notes": "Set starter_project to a trusted JLCEDA project that contains at least one schematic or PCB document.",
    }


def ensure_default_config(path: Path) -> None:
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(default_config(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Dry-run or execute JLCEDA MCP preflight")
    parser.add_argument("--execute", action="store_true", help="actually open JLCEDA/project")
    parser.add_argument("--dry-run", action="store_true", help="show actions only; default")
    parser.add_argument("--app", type=Path, default=None)
    parser.add_argument("--project", type=Path, default=None)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--init-config", action="store_true", help="create a default config file if missing")
    parser.add_argument("--status-dir", type=Path, default=DEFAULT_STATUS_DIR)
    parser.add_argument("--wait-bridge", type=int, default=20)
    parser.add_argument("--activate-document", action="store_true", help="simulate a project-tree double-click to open an editable document")
    parser.add_argument("--app-process-name", default="LCEDA-Pro")
    parser.add_argument("--keep-existing", action="store_true", help="do not terminate an existing JLCEDA process before opening")
    parser.add_argument("--remote-debugging-port", type=int, default=9222, help="Electron CDP port used for reliable project-tree activation")
    parser.add_argument("--wait-cdp", type=int, default=25, help="seconds to wait for Electron CDP after opening JLCEDA")
    parser.add_argument("--wait-tree-text", type=int, default=30, help="seconds to wait for the named project-tree document text to appear before CDP double-click")
    parser.add_argument("--no-remote-debugging", action="store_true", help="open JLCEDA without an Electron remote debugging port")
    parser.add_argument("--no-anti-throttle", action="store_true", help="do not pass Chromium anti-throttling flags (renderer background freeze prevention) at launch")
    parser.add_argument("--tree-document-text", default="", help="visible project-tree document name to activate with CDP, e.g. comm_converter_schematic")
    parser.add_argument("--tree-click-x", type=float, default=145.0, help="project-tree target x; window-relative unless --tree-click-absolute")
    parser.add_argument("--tree-click-y", type=float, default=197.0, help="project-tree target y; window-relative unless --tree-click-absolute")
    parser.add_argument("--tree-click-absolute", action="store_true", help="treat tree-click coordinates as absolute screen coordinates")
    parser.add_argument("--tree-click-method", choices=["auto", "cdp", "cgevent", "osascript"], default="auto")
    args = parser.parse_args()

    if args.init_config:
        ensure_default_config(args.config)
    config = default_config()
    config.update(load_config(args.config))
    app = args.app or Path(config.get("app") or DEFAULT_APP)
    project_text = str(args.project or config.get("starter_project") or "").strip()
    project = Path(project_text).expanduser() if project_text else None
    dry_run = not args.execute or args.dry_run

    print("JLCEDA preflight")
    print(f"- Mode: {'dry-run' if dry_run else 'execute'}")
    print(f"- App: {app} exists={app.exists()}")
    print(f"- Project: {project if project else '(none configured)'} exists={project.exists() if project else False}")
    print(f"- Config: {args.config} exists={args.config.exists()}")
    print(f"- Existing process handling: {'keep' if args.keep_existing else 'terminate before open'} ({args.app_process_name})")
    print(f"- Remote debugging: {'off' if args.no_remote_debugging else args.remote_debugging_port}")

    status_before = newest_status(args.status_dir)
    start_mtime = status_before.get("_mtime") if status_before else None

    if not app.exists():
        print("ERROR: JLCEDA app was not found.")
        return 2

    existing_pids = find_process_pids(args.app_process_name, app)
    if not args.keep_existing:
        if not terminate_existing_process(args.app_process_name, app, dry_run=dry_run):
            return 1
        existing_pids = []

    should_open = not (args.keep_existing and existing_pids)
    if not should_open:
        print(
            f"Keeping existing {args.app_process_name} process(es) "
            f"{', '.join(str(pid) for pid in existing_pids)}; not opening a new JLCEDA instance."
        )
    elif args.no_remote_debugging:
        open_args = ["open", "-n", str(app)]
        if not args.no_anti_throttle:
            open_args += ["--args", *ANTI_THROTTLE_FLAGS]
        run_open(open_args, dry_run)
        if project and project.exists():
            run_open(["open", str(project)], dry_run)
    else:
        open_args = ["open", "-n", str(app), "--args", f"--remote-debugging-port={args.remote_debugging_port}"]
        if not args.no_anti_throttle:
            open_args += ANTI_THROTTLE_FLAGS
        if project and project.exists():
            open_args.append(str(project))
        run_open(open_args, dry_run)

    if project and not project.exists():
        print("WARNING: configured project path does not exist; only the app would be opened.")
    elif not project:
        print("WARNING: no starter project configured. Set starter_project in the config file.")

    print("Next required UI state: an editable schematic or PCB tab must be active.")
    if args.activate_document and args.tree_click_method in ("auto", "cdp") and args.tree_document_text and not args.no_remote_debugging:
        wait_cdp_seconds = 0 if dry_run else (args.wait_cdp if should_open else 5)
        if dry_run:
            print(f"Would wait for CDP on 127.0.0.1:{args.remote_debugging_port}.")
        elif not wait_for_cdp(args.remote_debugging_port, wait_cdp_seconds):
            return 1
    if args.activate_document:
        ok = activate_tree_document(
            process_name=args.app_process_name,
            click_x=args.tree_click_x,
            click_y=args.tree_click_y,
            absolute=args.tree_click_absolute,
            method=args.tree_click_method,
            dry_run=dry_run,
            cdp_port=args.remote_debugging_port,
            document_text=args.tree_document_text,
            wait_tree_text=args.wait_tree_text,
        )
        if not ok:
            print("Document activation click failed.")
            return 1
    else:
        print("If the project opens to a shell/home page, use --activate-document to double-click a project-tree document row.")

    if dry_run:
        print("Dry-run complete. No app or bridge state was changed by this script.")
        return 0

    ok = wait_for_bridge(args.status_dir, args.wait_bridge, start_mtime)
    if not ok:
        print("Preflight needs UI activation of a schematic/PCB page before MCP tool calls.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
