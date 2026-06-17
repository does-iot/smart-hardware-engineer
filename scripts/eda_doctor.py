#!/usr/bin/env python3
"""EDA 一键环境自愈入口（傻瓜模式）。

给 Codex 用的**唯一**环境命令：开工前跑一次，写操作报"桥/环境"错时再跑一次。
它自己完成：探测 → 去抖（瞬态不当真）→ 分级自愈（先轻后重）→ copilot 自动降级 →
给出**单一结论**（READY / READY_DEGRADED / BLOCKED）并写状态文件。

Codex 只需：调用它 → 看最后一行结论 →
  READY / READY_DEGRADED  → 直接干活（DEGRADED 表示 copilot 不可用，跳过 copilot 即可）；
  BLOCKED                  → 按打印的"fix:"做那一件事，或转告用户。
**Codex 不要自己 lsof / 读状态文件 / 决定杀重启——都交给本脚本。**

自愈分级：
  Tier-A（不杀进程）：JLCEDA+CDP 在线但桥无客户端（多半是没激活可编辑页）→ 经 CDP 激活页。
  Tier-B（硬复位）：CDP 缺失 / JLCEDA 没起 / 8765 真故障 → 杀 JLCEDA 带 CDP 重启并激活页。
  copilot：8787 down → 若配了启动命令则重启；否则**降级**（不阻塞）。

前提：用户已确认"运行本 skill 时本机无其他 EDA 进程"，故默认允许自动杀/重启
（recovery.json 里 sole_user 默认 true；置 false 则只诊断不动手，输出 BLOCKED+命令）。

用法:
  eda_doctor.py                 # 探测+自愈+结论（默认）
  eda_doctor.py --no-heal       # 只诊断不动手
  eda_doctor.py --json          # 附机器可读结论
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import eda_recover as er  # 复用探测/去抖/端口逻辑，避免重复实现

PREFLIGHT = HERE / "jlceda_preflight.py"
RECOVER = HERE / "eda_recover.py"
DEFAULT_CONFIG = Path("/Users/apple/.codex/smart-hardware-engineer/recovery.json")
STATE_FILE = Path("/Users/apple/.codex/smart-hardware-engineer/eda_state.json")

CONFIG_TEMPLATE = {
    "project": "",
    "tree_document_text": "",
    "copilot_launch": "",
    "copilot_health_url": "",
    "projects_dir": "~/Documents/LCEDA-Pro/projects",
    "sole_user": True,
    "auto_heal": True,
    "_help": "project=要打开的 .eprj2；tree_document_text=项目树里可见的原理图/PCB名；"
             "copilot_launch=启动 copilot 8787 服务的命令(可空)；sole_user=true 允许自动杀/重启；"
             "projects_dir=JLCEDA 工程目录（doctor 会从 CDP 标题自动把当前打开的工程记入 project）。",
}


def ensure_config(path: Path) -> dict[str, Any]:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(CONFIG_TEMPLATE, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        cfg = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        cfg = {}
    out = dict(CONFIG_TEMPLATE)
    out.update(cfg or {})
    return out


def cdp_page_title(port: int) -> str | None:
    """从 CDP page target 读标题（通常含当前工程名），best-effort。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as r:
            targets = json.loads(r.read().decode("utf-8"))
        for t in targets:
            if t.get("type") == "page" and (t.get("title") or "").strip():
                return t["title"].strip()
    except Exception:
        return None
    return None


def cdp_editor_active(port: int) -> tuple[bool, str, str]:
    """JLCEDA 是否已停在可编辑的编辑器页（用 CDP target 的 url/title 判断）。

    返回 (active, url, title)。active=True 表示 JLCEDA 环境本身已就绪——
    此时若 8765/8787 仍 down，那是 Codex 托管的 MCP 问题，**不应**再去杀重启 JLCEDA。
    """
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as r:
            targets = json.loads(r.read().decode("utf-8"))
        for t in targets:
            if t.get("type") != "page":
                continue
            url = (t.get("url") or "")
            title = (t.get("title") or "")
            if "editor" in url or ".eprj2" in url or ".eprj2" in title or "嘉立创EDA" in title:
                return True, url, title
    except Exception:
        return False, "", ""
    return False, "", ""


def resolve_project(name: str, projects_dir: str) -> str | None:
    if not name:
        return None
    p = Path(projects_dir).expanduser() / f"{name}.eprj2"
    return str(p) if p.exists() else None


def remember_current_project(cfg: dict[str, Any], config_path: Path) -> None:
    """CDP 在线时，从标题把"当前打开的工程"自动记入 recovery.json（自维护，跨工程免手动）。

    非破坏：只在能解析到**真实存在**的 .eprj2 且与现有不同时更新；任何异常都吞掉。
    页面名(tree_document_text)无法可靠从 CDP 取，保持不变（仅更新 project）。
    """
    try:
        title = cdp_page_title(er.PORT_CDP)
        if not title:
            return
        # 标题可能是 "name" 或 "name - page" / "name — page"，取工程名段
        name = title.replace("—", " - ").split(" - ")[0].strip()
        path = resolve_project(name, cfg.get("projects_dir", "~/Documents/LCEDA-Pro/projects"))
        if path and path != cfg.get("project"):
            cfg["project"] = path
            try:
                config_path.parent.mkdir(parents=True, exist_ok=True)
                config_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
                print(f"  [记忆] 已把当前打开的工程记入 recovery.json: {name}")
            except Exception:
                pass
    except Exception:
        pass


def probe(cfg: dict[str, Any], debounce: int, interval: float) -> dict[str, Any]:
    jlceda = bool(er.pgrep("LCEDA-Pro"))
    cdp = er.cdp_ready(er.PORT_CDP)
    editor_active, editor_url, editor_title = cdp_editor_active(er.PORT_CDP) if cdp else (False, "", "")
    hub = er.hub_health(er.DEFAULT_STATUS_DIR, er.PORT_BRIDGE, debounce, interval)
    copilot = er.port_listening(er.PORT_COPILOT)
    copilot_health = None
    if copilot and cfg.get("copilot_health_url"):
        ok, _ = er.http_ok(cfg["copilot_health_url"])
        copilot_health = ok
    hub_up = hub["verdict"] in ("running", "transient")
    # JLCEDA 环境就绪 = CDP 在线 + JLCEDA 进程在 + 已停在可编辑编辑器页
    env_ok = bool(cdp and jlceda and editor_active)
    # 写通道：jlceda-mcp(8765) 或 easyeda-copilot(8787) 任一可用即可
    write_channel = bool(hub_up or copilot)
    return {"jlceda": jlceda, "cdp_9222": cdp,
            "editor_active": editor_active, "editor_url": editor_url, "editor_title": editor_title,
            "hub": hub, "hub_up": hub_up,
            "copilot_8787": copilot, "copilot_health": copilot_health,
            "env_ok": env_ok, "write_channel": write_channel}


def run(cmd: list[str], timeout: int) -> int:
    print("    $ " + " ".join(str(c) for c in cmd))
    try:
        r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=timeout)
        for ln in (r.stdout + r.stderr).splitlines():
            print("      | " + ln)
        return r.returncode
    except Exception as exc:
        print(f"      ! 执行失败: {exc}")
        return 1


def heal_tier_a(cfg: dict[str, Any]) -> None:
    """轻：不杀进程，经 CDP 激活可编辑页（JLCEDA+CDP 已在线时用）。"""
    cmd = [sys.executable, PREFLIGHT, "--execute", "--keep-existing", "--activate-document",
           "--remote-debugging-port", er.PORT_CDP, "--wait-bridge", "20"]
    if cfg.get("project"):
        cmd += ["--project", cfg["project"]]
    if cfg.get("tree_document_text"):
        cmd += ["--tree-document-text", cfg["tree_document_text"]]
    run(cmd, timeout=60)


def heal_tier_b(cfg: dict[str, Any]) -> None:
    """重：硬复位（杀 JLCEDA 带 CDP 重启并激活页）。"""
    cmd = [sys.executable, RECOVER, "--execute", "--sole-user"]
    if cfg.get("project"):
        cmd += ["--project", cfg["project"]]
    if cfg.get("tree_document_text"):
        cmd += ["--tree-document-text", cfg["tree_document_text"]]
    if cfg.get("copilot_launch"):
        cmd += ["--copilot-launch", cfg["copilot_launch"]]
    if cfg.get("copilot_health_url"):
        cmd += ["--copilot-health-url", cfg["copilot_health_url"]]
    run(cmd, timeout=120)


def heal_copilot(cfg: dict[str, Any]) -> None:
    launch = cfg.get("copilot_launch") or ""
    # 护栏：绝不 spawn 标准的 easyeda-copilot-mcp —— 它是 Codex 托管的 MCP，
    # 标准独立启动会与 Codex 的实例抢 8787（典型报错："Another easyeda-copilot-mcp
    # process may already be using this port"）。8787 由 Codex 管，重启 Codex 才是正解。
    if "easyeda-copilot-mcp" in launch:
        print("  [copilot] 跳过启动：copilot_launch 含 easyeda-copilot-mcp，会与 Codex 托管的 MCP 抢 8787。")
        print("            正解=重启 Codex 重新拉起该 MCP。已忽略此启动命令。")
        return
    if not launch:
        return
    cmd = [sys.executable, RECOVER, "--execute", "--sole-user", "--copilot-only", "--copilot-launch", launch]
    if cfg.get("copilot_health_url"):
        cmd += ["--copilot-health-url", cfg["copilot_health_url"]]
    run(cmd, timeout=40)


def cleanup_ports(ports: list[int], dry: bool) -> None:
    """一次性清理被孤儿/squatter 占住的端口（如我此前误启动的 8787 standalone）。"""
    for port in ports:
        holders = er.port_holders(port)
        if not holders:
            print(f"  端口 {port}: 无占用")
            continue
        for pid in holders:
            print(f"  端口 {port} 占用 PID {pid}: {er.proc_cmd(pid)[:90]}")
        er.kill_pids(holders, dry, f"释放端口 {port}")


def write_state(state: dict[str, Any]) -> None:
    try:
        STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser(description="EDA 一键环境自愈入口")
    ap.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    ap.add_argument("--no-heal", action="store_true", help="只诊断不动手")
    ap.add_argument("--cleanup-ports", action="store_true",
                    help="一次性释放 8787 上的 squatter（清理误启动的 standalone copilot），然后退出")
    ap.add_argument("--debounce", type=int, default=3)
    ap.add_argument("--debounce-interval", type=float, default=1.5)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    cfg = ensure_config(args.config)
    auto_heal = bool(cfg.get("auto_heal", True)) and not args.no_heal
    sole_user = bool(cfg.get("sole_user", True))
    actions: list[str] = []

    if args.cleanup_ports:
        print("EDA Doctor · 清理端口 squatter（仅 8787，不动 Codex 托管的 8765 hub）")
        cleanup_ports([er.PORT_COPILOT], dry=not sole_user)
        print("已释放 8787。随后重启 Codex，让 easyeda-copilot MCP 干净地重新绑定 8787。")
        return 0

    print("EDA Doctor · 探测中…")
    p = probe(cfg, args.debounce, args.debounce_interval)
    print(f"  JLCEDA={'on' if p['jlceda'] else 'off'}  CDP9222={'on' if p['cdp_9222'] else 'off'}  "
          f"可编辑页={'on' if p['editor_active'] else 'off'}  "
          f"hub8765={p['hub']['verdict']}  copilot8787={'on' if p['copilot_8787'] else 'off'}")
    if p["cdp_9222"]:
        remember_current_project(cfg, args.config)

    # === 决策完全基于"写通道是否可用"，绝不基于易误判的页面检测 ===
    # hub 'running' 已意味着 bridgeClientCount>0（桥已连=JLCEDA 必在可编辑页）。
    copilot_ok = bool(p["copilot_8787"]) and (p["copilot_health"] in (None, True))
    hub_up = p["hub_up"]
    channel_up = hub_up or copilot_ok

    if channel_up:
        # 已有可用写通道 → 一切正常，绝不重启/激活/动 JLCEDA。这是最重要的安全护栏。
        chans = ("jlceda-mcp " if hub_up else "") + ("easyeda-copilot" if copilot_ok else "")
        print(f"  [不动手] 已有可用写通道（{chans.strip()}）——桥已连即说明在可编辑页，直接放行。")
    elif auto_heal and sole_user:
        if not p["cdp_9222"] or not p["jlceda"]:
            # 环境真坏（JLCEDA 没起 / 没 CDP）→ 冷启动硬复位（此时没有可破坏的工作态）
            print("  [自愈·冷启动] JLCEDA/CDP 不在 → 带 CDP9222 冷启动并激活页")
            actions.append("cold-start")
            heal_tier_b(cfg)
            p = probe(cfg, args.debounce, args.debounce_interval)
        elif p["hub"]["verdict"] == "error_listening":
            # JLCEDA+CDP 在、hub 在听但桥没连（多半没停在可编辑页）→ 温和激活页（绝不杀 JLCEDA）
            print("  [自愈·温和] hub 在听但桥未连 → 经 CDP 激活可编辑页（不杀 JLCEDA）")
            actions.append("activate-page")
            heal_tier_a(cfg)
            p = probe(cfg, args.debounce, args.debounce_interval)
        else:
            # JLCEDA+CDP 正常但两个 Codex 托管 MCP 都 down → 杀重启 JLCEDA 修不了，不动它
            print("  [不动手] JLCEDA/CDP 正常但 8765/8787 两个 Codex 托管 MCP 都 down——"
                  "子进程修不了 Codex MCP，绝不重启 JLCEDA。")
        # 自愈后刷新通道判定
        copilot_ok = bool(p["copilot_8787"]) and (p["copilot_health"] in (None, True))
        hub_up = p["hub_up"]
        channel_up = hub_up or copilot_ok

    # === 多通道结论（绝不因页面检测失败而 BLOCKED）===
    if hub_up and copilot_ok:
        verdict, channel = "READY", "jlceda-mcp"
    elif hub_up:
        verdict, channel = "READY_DEGRADED", "jlceda-mcp"       # copilot off
    elif copilot_ok:
        verdict, channel = "READY_DEGRADED", "easyeda-copilot"  # 8765 off，改用 copilot 写
    elif p["jlceda"] and p["cdp_9222"]:
        verdict, channel = "NEEDS_RESTART", None                # 两个 Codex MCP 都 down，环境本身正常
    else:
        verdict, channel = "BLOCKED", None                      # JLCEDA/CDP 都没起

    state = {
        "verdict": verdict, "recommended_channel": channel,
        "env_ok": p["env_ok"], "editor_active": p["editor_active"], "editor_title": p["editor_title"],
        "cdp_9222": p["cdp_9222"], "jlceda_mcp_8765": hub_up, "copilot_8787": copilot_ok,
        "hub_verdict": p["hub"]["verdict"], "actions": actions,
        "checked_at": dt.datetime.now().isoformat(timespec="seconds"), "config": str(args.config),
    }
    write_state(state)

    print()
    if verdict == "READY":
        print("EDA_DOCTOR: READY —— 环境就绪，用 jlceda-mcp + 扩展API 直接干活。")
    elif verdict == "READY_DEGRADED" and channel == "jlceda-mcp":
        print("EDA_DOCTOR: READY_DEGRADED copilot=off —— 用 jlceda-mcp + 扩展API 干活；copilot 跳过。")
    elif verdict == "READY_DEGRADED" and channel == "easyeda-copilot":
        print("EDA_DOCTOR: READY_DEGRADED channel=easyeda-copilot —— jlceda-mcp(8765) 不可用，"
              "**改用 mcp__easyeda_copilot 通道写**（放置组件/查LCSC都能做）。每批写后回读确认。")
    elif verdict == "NEEDS_RESTART":
        print("EDA_DOCTOR: NEEDS_RESTART —— JLCEDA/CDP/可编辑页都正常，但 jlceda-mcp(8765) 与 "
              "easyeda-copilot(8787) 两个 **Codex 托管的 MCP** 都不可用。")
        print("  子进程无法重启 Codex 托管的 MCP。正解：**重启 Codex 会话**（会干净地重新拉起两个 MCP，"
              "JLCEDA 桥随即在可编辑页连上）。若 8787 被 squatter 占住，先跑：eda_doctor.py --cleanup-ports，再重启 Codex。")
        print("  备选（不重启）：用 scripts/cdp_eval.py 经 CDP 9222 直连 JLCEDA（无需 8765/8787），见 references/19。")
    else:
        if not p["jlceda"] or not p["cdp_9222"]:
            fix = "JLCEDA 没起或 CDP 9222 不可用：检查 recovery.json 的 project/tree_document_text，或硬复位失败原因。"
        elif not p["editor_active"]:
            fix = "JLCEDA 在但没停在可编辑页：在 GUI 打开一个原理图/PCB 页，或检查 tree_document_text 是否匹配。"
        else:
            fix = "环境异常，见上方探测。"
        print(f"EDA_DOCTOR: BLOCKED —— JLCEDA 环境未就绪。fix: {fix}")

    if args.json:
        print(json.dumps({"state": state, "probe": p}, ensure_ascii=False, indent=2, default=str))

    print("提示：随后由 agent 调一次 eda_context（或 cdp_eval 读当前页）确认工程/页一致再写。")
    # READY / READY_DEGRADED 视为可继续（exit 0）；NEEDS_RESTART/BLOCKED 为 1
    return 0 if verdict in ("READY", "READY_DEGRADED") else 1


if __name__ == "__main__":
    raise SystemExit(main())
