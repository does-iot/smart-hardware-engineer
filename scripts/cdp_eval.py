#!/usr/bin/env python3
"""经 CDP 9222 直连 JLCEDA 执行 JS —— 不依赖 8765 hub / 8787 copilot 的备用通道。

动机（见 references/19）：jlceda-mcp(8765) 与 easyeda-copilot(8787) 都是 Codex 托管的
MCP，子进程无法重启、且时有不稳。而 CDP 9222 在本机被证明稳定。本工具直接连 JLCEDA 的
编辑器渲染上下文执行 JS，可在两个 MCP 都 down 时**不重启 Codex** 也能读/写 JLCEDA。

⚠️ 关键现实：扩展 API 全局 `eda` 不一定在主世界可见（曾观察到主上下文只暴露 legacy SCH
对象、`eda` 为 undefined）。所以本工具先 **probe** 各执行上下文，定位 `eda` 在哪个上下文，
再在该上下文执行。若全机都探不到 `eda`，则只能读页面信息（标题/URL/可见状态），写操作仍需
8765/8787 或自建扩展（references/13、jlceda-extension/）。

用法:
  cdp_eval.py --probe                       # 探测 eda API 在哪个上下文 + 当前页信息
  cdp_eval.py --expr "typeof eda"           # 在能找到 eda 的上下文执行表达式
  cdp_eval.py --expr "eda.dmt_Pcb.getCurrentPcbInfo()" --json
  cdp_eval.py --file my_ops.js              # 执行一段 JS 文件
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import struct
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

PORT = 9222


# ---- 轻量 CDP over WebSocket（与 jlceda_preflight.py 同源实现）----
def _ws_send(sock: socket.socket, obj: dict[str, Any]) -> None:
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
    sock.sendall(header + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def _ws_recv(sock: socket.socket) -> dict[str, Any]:
    head = sock.recv(2)
    if len(head) < 2:
        raise EOFError("CDP ws closed")
    _, second = head
    size = second & 0x7F
    if size == 126:
        size = struct.unpack("!H", sock.recv(2))[0]
    elif size == 127:
        size = struct.unpack("!Q", sock.recv(8))[0]
    mask = sock.recv(4) if second & 0x80 else None
    chunks, remaining = [], size
    while remaining:
        c = sock.recv(remaining)
        if not c:
            raise EOFError("CDP ws closed mid payload")
        chunks.append(c)
        remaining -= len(c)
    payload = b"".join(chunks)
    if mask:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return json.loads(payload.decode("utf-8"))


def _editor_target(port: int) -> dict[str, Any] | None:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as r:
        targets = json.loads(r.read().decode("utf-8"))
    pages = [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
    for t in pages:
        u = t.get("url", "")
        if "editor" in u or ".eprj2" in u:
            return t
    return pages[0] if pages else None


def _connect(ws_url: str) -> socket.socket:
    parsed = urllib.parse.urlparse(ws_url)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    sock = socket.create_connection((parsed.hostname or "127.0.0.1", parsed.port or PORT), timeout=8)
    sock.settimeout(15)
    req = (f"GET {parsed.path} HTTP/1.1\r\nHost: {parsed.hostname}:{parsed.port}\r\n"
           "Upgrade: websocket\r\nConnection: Upgrade\r\n"
           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
    sock.sendall(req.encode())
    resp = sock.recv(4096)
    if b"101" not in resp.split(b"\r\n", 1)[0]:
        sock.close()
        raise RuntimeError("CDP websocket upgrade failed")
    return sock


class CDP:
    def __init__(self, sock: socket.socket):
        self.sock = sock
        self.id = 0

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self.id += 1
        ident = self.id
        _ws_send(self.sock, {"id": ident, "method": method, "params": params or {}})
        while True:
            msg = _ws_recv(self.sock)
            if msg.get("id") == ident:
                return msg


def evaluate(cdp: CDP, expr: str, context_id: int | None = None) -> dict[str, Any]:
    params: dict[str, Any] = {"expression": expr, "returnByValue": True, "awaitPromise": True}
    if context_id is not None:
        params["contextId"] = context_id
    return cdp.call("Runtime.evaluate", params)


def main() -> int:
    ap = argparse.ArgumentParser(description="经 CDP 9222 直连 JLCEDA 执行 JS")
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--probe", action="store_true", help="探测 eda API 所在上下文 + 当前页信息")
    ap.add_argument("--api", nargs="?", const="*", metavar="CLASS",
                    help="列出 eda 的类名；给类名(如 sch_PrimitiveComponent)则列出其方法名。运行时自查 API 用")
    ap.add_argument("--expr", help="要执行的 JS 表达式")
    ap.add_argument("--file", type=Path, help="要执行的 JS 文件")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    try:
        target = _editor_target(args.port)
    except Exception as exc:
        print(f"无法读取 CDP target（9222 不可用？）: {exc}", file=sys.stderr)
        return 2
    if not target:
        print("未找到 JLCEDA 编辑器 page target。", file=sys.stderr)
        return 2

    sock = _connect(target["webSocketDebuggerUrl"])
    cdp = CDP(sock)
    cdp.call("Runtime.enable")
    try:
        if args.api:
            if args.api == "*":
                r = evaluate(cdp, "(typeof eda==='object') ? Object.keys(eda).sort() : 'eda undefined'")
                v = r.get("result", {}).get("result", {}).get("value")
                print("eda 类列表：" if isinstance(v, list) else v)
                if isinstance(v, list):
                    for k in v:
                        print(" ", k)
            else:
                expr = (f"(typeof eda==='object' && eda['{args.api}']) ? "
                        f"Object.getOwnPropertyNames(Object.getPrototypeOf(eda['{args.api}']))"
                        f".filter(n=>n!=='constructor').sort() : 'not found / eda undefined'")
                r = evaluate(cdp, expr)
                v = r.get("result", {}).get("result", {}).get("value")
                print(f"eda.{args.api} 方法：" if isinstance(v, list) else v)
                if isinstance(v, list):
                    for k in v:
                        print(" ", k)
            print("\n提示：方法完整签名查 references/20 或 jlceda-mcp api_search；细到参数类型查官方方法页。")
            return 0

        if args.probe or (not args.expr and not args.file):
            # 当前页信息
            info = evaluate(cdp, "({title: document.title, url: location.href})")
            page = info.get("result", {}).get("result", {}).get("value", {})
            print(f"页面 title: {page.get('title')}")
            print(f"页面 url:   {page.get('url')}")
            # 探测 eda 在主世界是否可见
            for probe_expr in ["typeof eda", "typeof window.eda", "typeof SCH", "typeof JLCEDA"]:
                r = evaluate(cdp, probe_expr)
                v = r.get("result", {}).get("result", {}).get("value")
                print(f"  {probe_expr:24} = {v}")
            print("\n说明：若 `typeof eda` = 'object' → 可直接经 CDP 调 eda.* 读写（无需 8765/8787）。")
            print("      若全为 'undefined' → 扩展 API 不在主世界；写操作仍需 8765/8787 或自建扩展。")
            return 0

        expr = args.expr or (args.file.read_text(encoding="utf-8") if args.file else "")
        r = evaluate(cdp, expr)
        if args.json:
            print(json.dumps(r, ensure_ascii=False, indent=2, default=str))
        else:
            res = r.get("result", {}).get("result", {})
            exc = r.get("result", {}).get("exceptionDetails") or r.get("exceptionDetails")
            if exc:
                print("执行异常:", json.dumps(exc, ensure_ascii=False))
                return 1
            print(res.get("value", res))
        return 0
    finally:
        sock.close()


if __name__ == "__main__":
    raise SystemExit(main())
