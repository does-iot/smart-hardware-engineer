#!/usr/bin/env python3
"""EDA 环境硬复位（杀死 + 重启），见 references/19。

适用场景（用户已确认"运行本 skill 时没有其他进程使用 EDA 相关软件"，故可放心强杀）：
  - EasyEDA Copilot MCP 8787 工具状态没恢复（端口被卡死/桥未重连）；
  - 普通启动的 JLCEDA 没有 CDP 9222 调试端口（启动时没带 --remote-debugging-port）。

可靠思路：
  1) 盘点 EDA 相关进程与端口（9222/8787/8765/7655）。
  2) 杀 JLCEDA（LCEDA-Pro），并释放 8787 上残留的 copilot 端口持有者
     （JLCEDA 一旦被杀，其渲染进程内的 8787/8765 服务/客户端即随之失效，
      此时 8787 上任何残留持有者都是孤儿，可安全清理）。
  3) 带 --remote-debugging-port=9222 + anti-throttling 重启 JLCEDA 并打开工程、激活可编辑页
     （复用 jlceda_preflight.py，避免重复 CDP 逻辑）。
  4) 可选：用配置的命令重启 copilot 服务；等 8787 健康。
  5) 验证 9222 CDP、8787、8765 桥客户端、（由 agent 另跑）eda_context 全部就绪。

安全红线：默认**不杀** Codex 托管的 jlceda-mcp hub（8765/7655 的 node 进程）——
  杀它会切断本会话的 jlceda-mcp 工具。JLCEDA 的桥客户端在渲染进程里，重启 JLCEDA +
  激活可编辑页即可让 8765 的 bridgeClientCount 恢复，无需动 hub。
  仅在 --reset-hub 时才清理 hub（会要求新开会话/重连，慎用）。

用法:
  eda_recover.py --dry-run                          # 仅盘点+预演（默认）
  eda_recover.py --execute --sole-user \
      --project /path/to/project.eprj2 \
      --tree-document-text <可见的原理图或PCB名>      # 真正执行硬复位
  可选: --copilot-launch "<启动copilot服务的命令>" --copilot-health-url http://127.0.0.1:8787/health
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shlex
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
PREFLIGHT = HERE / "jlceda_preflight.py"
DEFAULT_APP = Path("/Applications/嘉立创EDA(专业版).app")
DEFAULT_STATUS_DIR = Path("/Users/apple/.codex/jlceda-mcp-hub")
DEFAULT_CONFIG = Path("/Users/apple/.codex/smart-hardware-engineer/recovery.json")

# 端口角色
PORT_CDP = 9222       # JLCEDA Electron 远程调试
PORT_COPILOT = 8787   # EasyEDA Copilot 服务
PORT_BRIDGE = 8765    # jlceda-mcp 桥 hub
PORT_HUB_HTTP = 7655  # jlceda-mcp hub HTTP


def load_config(path: Path) -> dict[str, Any]:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def sh(args: list[str], timeout: float = 10) -> tuple[int, str]:
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout + r.stderr)
    except Exception as exc:
        return 1, f"<error: {exc}>"


def port_holders(port: int) -> list[int]:
    """返回监听/占用该端口的 PID（macOS: lsof）。"""
    code, out = sh(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"])
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if line.isdigit():
            pid = int(line)
            if pid != os.getpid():
                pids.append(pid)
    return sorted(set(pids))


def port_listening(port: int, timeout: float = 1.0) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except Exception:
        return False


def proc_cmd(pid: int) -> str:
    code, out = sh(["ps", "-p", str(pid), "-o", "command="])
    return out.strip().splitlines()[0] if out.strip() else ""


def pgrep(name: str) -> list[int]:
    code, out = sh(["pgrep", "-x", name])
    return [int(x) for x in out.split() if x.strip().isdigit()]


def http_ok(url: str, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return (200 <= r.status < 500), f"HTTP {r.status}"
    except Exception as exc:
        return False, str(exc)


def cdp_ready(port: int) -> bool:
    ok, _ = http_ok(f"http://127.0.0.1:{port}/json/list")
    if not ok:
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as r:
            targets = json.loads(r.read().decode("utf-8"))
        return any(t.get("type") == "page" and t.get("webSocketDebuggerUrl") for t in targets)
    except Exception:
        return False


def newest_bridge_status(status_dir: Path) -> dict[str, Any] | None:
    """只读**最新一个** status 文件（读全部会把陈旧 error 当成现状，造成误判）。"""
    files = glob.glob(str(status_dir / "*status*.json"))
    if not files:
        return None
    p = max(files, key=lambda x: Path(x).stat().st_mtime)
    try:
        d = json.loads(Path(p).read_text(encoding="utf-8"))
        return {"runtimeStatus": d.get("runtimeStatus"),
                "bridgeClientCount": int(d.get("bridgeClientCount") or 0),
                "path": str(p)}
    except Exception:
        return None


def hub_health(status_dir: Path, port: int, samples: int, interval: float) -> dict[str, Any]:
    """对 8765 hub 做**去抖**判定：多次轮询最新 status + 端口监听，区分瞬态/持久。

    瞬态 error（如 copilot 调用瞬间拖停渲染端心跳导致 error/0 后自恢复）不应被当作真故障。
    """
    obs = []
    for i in range(max(1, samples)):
        st = newest_bridge_status(status_dir)
        obs.append({"listening": port_listening(port), "status": st})
        if i < samples - 1:
            time.sleep(interval)
    def running(o):
        s = o["status"]
        return bool(s and s.get("runtimeStatus") == "running" and s.get("bridgeClientCount", 0) > 0)
    last = obs[-1]
    listening = last["listening"]
    if listening and running(last):
        verdict = "running"           # 端口在听 + 最新 status 健康
    elif listening and any(running(o) for o in obs):
        verdict = "transient"         # 端口在听 + 窗口内出现过健康 → 瞬态抖动，已/将自恢复
    elif listening:
        verdict = "error_listening"   # 端口在听但持续非 running → 需 agent 用 eda_context 实证
    else:
        verdict = "down"              # 端口没了（或 status 称 running 却无人监听=陈旧）→ 真故障
    return {"verdict": verdict, "listening": listening,
            "last": last["status"], "observations": obs}


def kill_pids(pids: list[int], dry: bool, label: str) -> None:
    if not pids:
        print(f"  {label}: 无")
        return
    print(f"  {label}: {pids}")
    for pid in pids:
        print(f"    cmd[{pid}]: {proc_cmd(pid)[:90]}")
    if dry:
        print(f"    （dry-run）将 TERM→KILL 上述 PID")
        return
    for pid in pids:
        sh(["kill", "-TERM", str(pid)])
    time.sleep(1.0)
    still = [pid for pid in pids if proc_cmd(pid)]
    for pid in still:
        sh(["kill", "-KILL", str(pid)])
    time.sleep(0.5)


def inventory() -> dict[str, Any]:
    inv = {
        "processes": {"LCEDA-Pro": pgrep("LCEDA-Pro")},
        "ports": {},
    }
    for name, port in [("cdp", PORT_CDP), ("copilot", PORT_COPILOT),
                       ("bridge", PORT_BRIDGE), ("hub_http", PORT_HUB_HTTP)]:
        inv["ports"][name] = {"port": port, "listening": port_listening(port),
                              "holders": port_holders(port)}
    return inv


def print_inventory(inv: dict[str, Any]) -> None:
    print("环境盘点:")
    print(f"  JLCEDA(LCEDA-Pro) 进程: {inv['processes']['LCEDA-Pro'] or '无'}")
    for name, d in inv["ports"].items():
        flag = "监听" if d["listening"] else "未监听"
        print(f"  {name:8} :{d['port']:<5} {flag}  holders={d['holders'] or '无'}")


def run_preflight(args: argparse.Namespace, dry: bool) -> int:
    cmd = [sys.executable, str(PREFLIGHT),
           "--app-process-name", "LCEDA-Pro",
           "--remote-debugging-port", str(args.cdp_port),
           "--wait-bridge", str(args.wait_bridge),
           "--wait-cdp", str(args.wait_cdp)]
    if args.project:
        cmd += ["--project", str(args.project)]
    if args.tree_document_text:
        cmd += ["--activate-document", "--tree-document-text", args.tree_document_text]
    cmd += ["--execute"] if not dry else ["--dry-run"]
    print("  调用 preflight:", " ".join(shlex.quote(c) for c in cmd))
    code, out = sh(cmd, timeout=max(60, args.wait_cdp + args.wait_bridge + 30))
    for line in out.splitlines():
        print("    | " + line)
    return code


def restart_copilot(launch_cmd: str | None, health_url: str | None, port: int, dry: bool, wait: int) -> bool:
    if launch_cmd:
        print(f"  重启 copilot: {launch_cmd}")
        if not dry:
            try:
                subprocess.Popen(shlex.split(launch_cmd), stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, start_new_session=True)
            except Exception as exc:
                print(f"    启动失败: {exc}")
                return False
    else:
        print("  未配置 copilot 启动命令。注意：实测 8787 与 JLCEDA 存活相互独立"
              "（JLCEDA+CDP 在线时 8787 仍可能 down），**重启 JLCEDA 不能修 8787**。")
        print("  需要恢复 8787 时：① 配置 --copilot-launch（或 recovery.json.copilot_launch）启动 copilot 服务；"
              "② 或重新初始化 easyeda-copilot MCP（必要时新开 Codex 会话）。")
        print("  copilot 是**可选**能力：未恢复不阻塞主流程——核心走 jlceda-mcp + 扩展API。")
    if dry:
        return True
    deadline = time.time() + wait
    while time.time() < deadline:
        if port_listening(port):
            if health_url:
                ok, msg = http_ok(health_url)
                if ok:
                    print(f"    copilot 健康: {msg}")
                    return True
            else:
                print(f"    copilot 端口 {port} 已监听")
                return True
        time.sleep(1)
    return port_listening(port)


def verify(args: argparse.Namespace) -> dict[str, Any]:
    hub = hub_health(args.status_dir, PORT_BRIDGE, args.debounce, args.debounce_interval)
    res = {
        "cdp_9222": cdp_ready(args.cdp_port),
        "copilot_8787": port_listening(PORT_COPILOT),
        "hub_8765": hub,
    }
    if args.copilot_health_url:
        ok, msg = http_ok(args.copilot_health_url)
        res["copilot_health"] = {"ok": ok, "msg": msg}
    return res


def main() -> int:
    ap = argparse.ArgumentParser(description="EDA 环境硬复位（杀死+重启）")
    ap.add_argument("--execute", action="store_true", help="真正执行（默认 dry-run）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--sole-user", action="store_true",
                    help="确认本机没有其他进程在用 EDA 软件，授权强杀（--execute 时必需）")
    ap.add_argument("--project", type=Path, default=None)
    ap.add_argument("--tree-document-text", default="", help="要激活的可编辑文档名（原理图/PCB）")
    ap.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    ap.add_argument("--status-dir", type=Path, default=DEFAULT_STATUS_DIR)
    ap.add_argument("--cdp-port", type=int, default=PORT_CDP)
    ap.add_argument("--wait-cdp", type=int, default=25)
    ap.add_argument("--wait-bridge", type=int, default=30)
    ap.add_argument("--copilot-launch", default=None, help="重启 copilot 服务的命令")
    ap.add_argument("--copilot-health-url", default=None)
    ap.add_argument("--copilot-wait", type=int, default=20)
    ap.add_argument("--copilot-only", action="store_true",
                    help="只恢复 copilot 8787，不触碰 JLCEDA（8787 独立于 JLCEDA）")
    ap.add_argument("--debounce", type=int, default=3,
                    help="8765 hub 去抖采样次数（瞬态 error 不算真故障）")
    ap.add_argument("--debounce-interval", type=float, default=1.5, help="去抖采样间隔(秒)")
    ap.add_argument("--reset-hub", action="store_true",
                    help="同时清理 jlceda-mcp hub(8765/7655)；会切断本会话 jlceda-mcp，慎用")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    cfg = load_config(args.config)
    args.project = args.project or (Path(cfg["project"]).expanduser() if cfg.get("project") else None)
    args.tree_document_text = args.tree_document_text or cfg.get("tree_document_text", "")
    args.copilot_launch = args.copilot_launch or cfg.get("copilot_launch")
    args.copilot_health_url = args.copilot_health_url or cfg.get("copilot_health_url")

    dry = not args.execute or args.dry_run

    print("=" * 60)
    print(f"EDA 硬复位 · 模式={'dry-run' if dry else 'EXECUTE'}")
    print("=" * 60)

    inv = inventory()
    print_inventory(inv)

    if not dry and not args.sole_user:
        print("\n拒绝执行：--execute 需同时 --sole-user 确认本机无其他 EDA 进程在用。")
        return 2

    print("\n[1] 停止阶段")
    if not args.copilot_only:
        kill_pids(inv["processes"]["LCEDA-Pro"], dry, "杀 JLCEDA(LCEDA-Pro)")
        if not dry:
            time.sleep(0.8)
    else:
        print("  --copilot-only：不触碰 JLCEDA，只处理 copilot 8787")
    # 释放 8787 copilot 持有者（8787 独立于 JLCEDA：可能是卡死的 copilot 服务进程）
    kill_pids(port_holders(PORT_COPILOT), dry, f"释放 copilot 端口 {PORT_COPILOT} 持有者")
    if args.reset_hub:
        print("  ⚠ --reset-hub：清理 jlceda-mcp hub（会切断本会话 jlceda-mcp，需新开会话/重连）")
        kill_pids(port_holders(PORT_BRIDGE) + port_holders(PORT_HUB_HTTP), dry, "杀 hub(8765/7655)")
    else:
        print(f"  保留 jlceda-mcp hub(8765/7655)：不误杀 Codex 托管的 MCP（重启 JLCEDA 即可恢复桥客户端）")

    if args.copilot_only:
        print("\n[2] （--copilot-only）跳过 JLCEDA 重启")
        pf = 0
    else:
        print("\n[2] 重启 JLCEDA（带 CDP 9222 + anti-throttle）+ 激活可编辑页")
        pf = run_preflight(args, dry)
        print(f"  preflight 返回码: {pf}")

    print("\n[3] 恢复 copilot 8787")
    restart_copilot(args.copilot_launch, args.copilot_health_url, PORT_COPILOT, dry, args.copilot_wait)

    print("\n[4] 验证（hub 去抖判定，避免把瞬态 error 当真故障）")
    if dry:
        print("  （dry-run）跳过实测验证。执行模式将：CDP9222 + copilot8787 + 8765去抖判定。")
        res = {}
    else:
        res = verify(args)
        def f(b): return "✅" if b else "❌"
        hub = res["hub_8765"]
        hub_ok = hub["verdict"] in ("running", "transient")
        print(f"  {f(res['cdp_9222'])} CDP 9222 调试端口（page target 就绪）")
        print(f"  {f(hub_ok)} jlceda-mcp 桥 8765：{hub['verdict']}  last={hub['last']}")
        if hub["verdict"] == "transient":
            print("      （窗口内出现过 running/1，判为瞬态抖动——非真故障，无需破坏性恢复）")
        elif hub["verdict"] == "error_listening":
            print("      （端口在听但持续非 running：让 agent 调一次 eda_context 实证；仍不行再考虑 --reset-hub/新会话）")
        cp = "✅监听" if res["copilot_8787"] else "⚪未监听(可选)"
        print(f"  {cp} copilot 8787" +
              (f"  健康={res.get('copilot_health',{}).get('ok')}" if 'copilot_health' in res else "") +
              "  —— copilot 为可选能力，down 不阻塞主流程")

    if args.json:
        print(json.dumps({"inventory": inv, "preflight_code": pf, "verify": res},
                         ensure_ascii=False, indent=2, default=str))

    if not dry:
        hub = res["hub_8765"]
        core_ok = (res.get("cdp_9222") or args.copilot_only) and hub["verdict"] in ("running", "transient")
        print("\n核心结果（CDP + 8765）:", "✅ 绿，可继续。" if core_ok else "❌ 仍有未恢复——见上。")
        if not res["copilot_8787"]:
            print("copilot 8787: ⚪ 未恢复 —— 这是**可选**能力，按规则降级继续（核心用 jlceda-mcp + 扩展API）。")
            if not args.copilot_launch:
                print("  要真正恢复 8787：配 --copilot-launch / recovery.json.copilot_launch，"
                      "或重新初始化 easyeda-copilot MCP（必要时新开会话）。重启 JLCEDA 不能修 8787。")
        print("提示：随后由 agent 调一次 eda_context 确认工程/页一致，再开始写操作。")
        # copilot 不计入失败：核心绿即放行
        return 0 if core_ok else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
