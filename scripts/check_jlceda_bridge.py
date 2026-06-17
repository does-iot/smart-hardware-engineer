#!/usr/bin/env python3
"""Passive JLCEDA bridge environment check.

This script is intentionally read-only by default. It does not start JLCEDA,
does not kill processes, and does not bind to the bridge port.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import socket
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


DEFAULT_APP = Path("/Applications/嘉立创EDA(专业版).app")
DEFAULT_STATUS_DIR = Path("/Users/apple/.codex/jlceda-mcp-hub")


def iso_from_mtime(path: Path) -> str:
    return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).isoformat()


def load_json(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def codex_mcp_list() -> str:
    try:
        result = subprocess.run(
            ["codex", "mcp", "list"],
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=8,
        )
        return result.stdout
    except Exception as exc:
        return f"codex mcp list unavailable: {exc}"


def check_tcp(host: str, port: int, timeout: float) -> tuple[bool, str]:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, "tcp_connect_ok"
    except Exception as exc:
        return False, str(exc)


def collect_report(args: argparse.Namespace) -> dict[str, Any]:
    status_files = [Path(p) for p in glob.glob(str(args.status_dir / "*status*.json"))]
    status_entries: list[dict[str, Any]] = []
    for path in sorted(status_files, key=lambda item: item.stat().st_mtime, reverse=True):
        data = load_json(path) or {}
        status_entries.append(
            {
                "path": str(path),
                "mtime_utc": iso_from_mtime(path),
                "runtimeStatus": data.get("runtimeStatus"),
                "runtimeMessage": data.get("runtimeMessage"),
                "bridgeClientCount": data.get("bridgeClientCount"),
                "bridgeClientIds": data.get("bridgeClientIds"),
                "lastErrorMessage": data.get("lastErrorMessage"),
                "updatedAt": data.get("updatedAt"),
            }
        )

    mcp_output = codex_mcp_list()
    report: dict[str, Any] = {
        "app": {
            "path": str(args.app),
            "exists": args.app.exists(),
        },
        "mcp": {
            "jlceda_mcp_registered": "jlceda-mcp" in mcp_output,
            "easyeda_copilot_registered": "easyeda-copilot" in mcp_output,
            "codex_mcp_list_excerpt": "\n".join(mcp_output.splitlines()[:8]),
        },
        "status_dir": {
            "path": str(args.status_dir),
            "exists": args.status_dir.exists(),
            "status_files": status_entries,
        },
        "diagnosis": [],
    }

    newest = status_entries[0] if status_entries else {}
    if not args.app.exists():
        report["diagnosis"].append("未找到嘉立创EDA专业版应用。")
    if not report["mcp"]["jlceda_mcp_registered"]:
        report["diagnosis"].append("Codex 全局 MCP 中未看到 jlceda-mcp。")
    if not status_entries:
        report["diagnosis"].append("未发现 JLCEDA MCP hub 状态文件。")
    elif newest.get("bridgeClientCount", 0) and newest.get("runtimeStatus") == "running":
        report["diagnosis"].append("桥接状态看起来已连接；如果工具不可见，可能需要新开 Codex 会话。")
    elif newest.get("runtimeStatus") == "running":
        report["diagnosis"].append("MCP hub 在运行，但桥接客户端为 0；通常表示 JLCEDA 未打开原理图/PCB可编辑页。")
    else:
        report["diagnosis"].append("MCP hub 未处于 running 状态；Codex 工具调用时可能会再拉起。")

    if args.tcp:
        ok, message = check_tcp(args.host, args.port, args.timeout)
        report["tcp_probe"] = {"host": args.host, "port": args.port, "ok": ok, "message": message}

    return report


def print_human(report: dict[str, Any]) -> None:
    print("JLCEDA Bridge passive check")
    print(f"- App exists: {report['app']['exists']} ({report['app']['path']})")
    print(f"- jlceda-mcp registered: {report['mcp']['jlceda_mcp_registered']}")
    print(f"- easyeda-copilot registered: {report['mcp']['easyeda_copilot_registered']}")
    print(f"- Status dir exists: {report['status_dir']['exists']} ({report['status_dir']['path']})")
    files = report["status_dir"]["status_files"]
    if files:
        newest = files[0]
        print(f"- Newest status: {newest['path']}")
        print(f"  runtimeStatus: {newest.get('runtimeStatus')}")
        print(f"  bridgeClientCount: {newest.get('bridgeClientCount')}")
        print(f"  updatedAt: {newest.get('updatedAt')}")
        if newest.get("lastErrorMessage"):
            print(f"  lastErrorMessage: {newest.get('lastErrorMessage')}")
    else:
        print("- Newest status: none")
    for item in report["diagnosis"]:
        print(f"- Diagnosis: {item}")
    if "tcp_probe" in report:
        probe = report["tcp_probe"]
        print(f"- TCP probe {probe['host']}:{probe['port']}: {probe['ok']} ({probe['message']})")


def main() -> int:
    parser = argparse.ArgumentParser(description="Passive JLCEDA bridge environment check")
    parser.add_argument("--app", type=Path, default=DEFAULT_APP)
    parser.add_argument("--status-dir", type=Path, default=DEFAULT_STATUS_DIR)
    parser.add_argument("--json", action="store_true", help="print JSON report")
    parser.add_argument("--tcp", action="store_true", help="optionally probe TCP port without binding it")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--timeout", type=float, default=1.0)
    args = parser.parse_args()

    report = collect_report(args)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print_human(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
