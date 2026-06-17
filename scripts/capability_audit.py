#!/usr/bin/env python3
"""能力体检（见 references/15）。

对齐"声明能力"与"实测可用"：检查 JLCEDA、桥、MCP、运行时、工具链等，
产出审计报告，并把 last_audit 时间写回 capabilities.yaml（仅改该行）。

用法:
  capability_audit.py [--json] [--write]
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CAPS = ROOT / "capabilities" / "capabilities.yaml"
JLCEDA_APP = Path("/Applications/嘉立创EDA(专业版).app")
STATUS_DIR = Path("/Users/apple/.codex/jlceda-mcp-hub")


def cmd_out(args: list[str], timeout: float = 8) -> str:
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return (r.stdout + r.stderr).strip()
    except Exception as exc:
        return f"<error: {exc}>"


def check_version(cmd: str, args: list[str], min_ver: tuple[int, ...]) -> dict:
    path = shutil.which(cmd)
    if not path:
        return {"present": False, "path": None, "version": None, "ok": False}
    out = cmd_out([cmd] + args)
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", out)
    ver = tuple(int(x) for x in m.groups()) if m else None
    ok = bool(ver and ver >= min_ver)
    return {"present": True, "path": path, "version": ".".join(map(str, ver)) if ver else out, "ok": ok}


def port_listening(host: str, port: int, timeout: float = 1.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except Exception:
        return False


def newest_bridge_status() -> dict | None:
    files = glob.glob(str(STATUS_DIR / "*status*.json"))
    if not files:
        return None
    p = max(files, key=lambda x: Path(x).stat().st_mtime)
    try:
        return json.loads(Path(p).read_text(encoding="utf-8"))
    except Exception:
        return None


def python_module(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False


def audit() -> dict:
    report: dict = {"audited_at": dt.datetime.now().isoformat(timespec="seconds"), "checks": {}}
    c = report["checks"]

    # 运行时
    c["python"] = {"version": sys.version.split()[0], "ok": sys.version_info >= (3, 10)}
    c["node"] = check_version("node", ["-v"], (20, 5, 0))
    c["jsonschema"] = {"present": python_module("jsonschema"), "ok": python_module("jsonschema")}

    # JLCEDA
    c["jlceda_app"] = {"path": str(JLCEDA_APP), "exists": JLCEDA_APP.exists(), "ok": JLCEDA_APP.exists()}
    pgrep = cmd_out(["pgrep", "-x", "LCEDA-Pro"])
    c["jlceda_process"] = {"running": bool(pgrep and pgrep.split() and pgrep[0].isdigit()), "pids": pgrep}

    # 桥
    status = newest_bridge_status()
    c["bridge_status_file"] = {
        "found": status is not None,
        "runtimeStatus": (status or {}).get("runtimeStatus"),
        "bridgeClientCount": (status or {}).get("bridgeClientCount"),
        "note": "状态文件可能过期，写前仍需 lsof + eda_context 双确认",
    }
    c["bridge_port_8765"] = {"listening": port_listening("127.0.0.1", 8765)}
    c["bridge_port_7655"] = {"listening": port_listening("127.0.0.1", 7655)}

    # MCP 注册
    mcp = cmd_out(["codex", "mcp", "list"])
    c["mcp"] = {
        "jlceda_mcp": "jlceda-mcp" in mcp,
        "easyeda_copilot": "easyeda-copilot" in mcp,
        "computer_use": "computer-use" in mcp,
        "raw_available": not mcp.startswith("<error"),
    }

    # 可选工具
    c["freerouting"] = {"present": shutil.which("freerouting") is not None or bool(glob.glob("/Applications/*[Ff]reerouting*"))}

    # 自建扩展是否已构建
    eext = glob.glob(str(ROOT / "jlceda-extension" / "build" / "dist" / "*.eext"))
    c["self_extension_built"] = {"built": bool(eext), "artifacts": eext}

    # 汇总短板
    gaps = []
    if not c["jlceda_app"]["exists"]:
        gaps.append("JLCEDA 专业版未安装")
    if not c["node"]["ok"]:
        gaps.append("Node < 20.5.0：无法构建自建扩展")
    if not c["jsonschema"]["ok"]:
        gaps.append("jsonschema 缺失：ir_validate 降级为内置检查（可 pip install jsonschema 增强）")
    if not c["bridge_port_8765"]["listening"] and not c["self_extension_built"]["built"]:
        gaps.append("无可用控制通道：桥未监听且自建扩展未构建（按 references/15 填补）")
    report["gaps"] = gaps
    return report


def write_last_audit(ts: str) -> bool:
    if not CAPS.exists():
        return False
    try:
        text = CAPS.read_text(encoding="utf-8")
        new = re.sub(r"^last_audit:.*$", f"last_audit: {ts}", text, count=1, flags=re.MULTILINE)
        CAPS.write_text(new, encoding="utf-8")
        return True
    except Exception:
        return False


def main() -> int:
    ap = argparse.ArgumentParser(description="能力体检")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--write", action="store_true", help="把 last_audit 写回 capabilities.yaml")
    args = ap.parse_args()

    report = audit()
    if args.write:
        ok = write_last_audit(report["audited_at"])
        report["last_audit_written"] = ok

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    c = report["checks"]
    print(f"能力体检 @ {report['audited_at']}\n")
    def line(label, ok, detail=""):
        print(f"  [{'✅' if ok else '❌'}] {label}{('  ' + detail) if detail else ''}")
    line("Python>=3.10", c["python"]["ok"], c["python"]["version"])
    line("Node>=20.5", c["node"]["ok"], str(c["node"].get("version")))
    line("jsonschema", c["jsonschema"]["ok"])
    line("JLCEDA 应用", c["jlceda_app"]["exists"], c["jlceda_app"]["path"])
    line("JLCEDA 进程", c["jlceda_process"]["running"], c["jlceda_process"]["pids"])
    line("桥端口 8765 监听", c["bridge_port_8765"]["listening"])
    line("jlceda-mcp 已注册", c["mcp"]["jlceda_mcp"])
    line("自建扩展已构建", c["self_extension_built"]["built"])
    line("freerouting 可用(可选)", c["freerouting"]["present"])
    print()
    if report["gaps"]:
        print("短板/缺口:")
        for g in report["gaps"]:
            print(f"  - {g}")
        print("→ 按 references/15-capability-self-extension.md 的填补协议处理（装全局需用户确认）。")
    else:
        print("未发现阻断性短板。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
