#!/usr/bin/env python3
"""读取 .brd 板文件 → 结构化摘要 / 部分 Design IR（见 references/18）。

支持:
  - Eagle .brd（v6+ XML）：完整解析板框、元件、网络 → JSON 摘要，可选导出部分 IR。
  - Allegro .brd（二进制）：识别并给出处理路径（不自解析二进制）。
  - 其它/未知：识别失败时给建议。

用法:
  brd_reader.py board.brd [--json] [--to-ir out.ir.json]

设计原则：这是**输入适配器**，产出的是"草稿"。结果必须经 ir_validate(Gate-1) 与
人工确认后才能进入驱动落 JLCEDA。优先考虑让 JLCEDA 原生导入（见 references/18）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

POWER_RE = re.compile(r"^(VCC|VDD|VBUS|VIN|VBAT|\+?\d+V\d*|\+\d+V|V\d+|3V3|5V|1V8|VDDA)$", re.I)
GND_RE = re.compile(r"^(A?GND|D?GND|PGND|GNDA|GNDD|VSS|VSSA)$", re.I)


def detect_format(path: Path) -> str:
    head = path.read_bytes()[:4096]
    txt = head.decode("utf-8", errors="ignore")
    if "<eagle" in txt or txt.lstrip().startswith("<?xml"):
        return "eagle-xml"
    # Allegro 二进制常见特征：非文本、含 "Allegro"/版本魔数
    if b"Allegro" in head or b"allegro" in head:
        return "allegro-binary"
    # 大量不可打印字节 → 二进制（很可能 Allegro 或其它专有）
    nonprint = sum(1 for b in head if b < 9 or (13 < b < 32))
    if nonprint > len(head) * 0.10:
        return "binary-unknown"
    return "unknown"


def guess_net_class(name: str) -> str:
    if GND_RE.match(name):
        return "gnd"
    if POWER_RE.match(name):
        return "power"
    if re.search(r"(USB|DP|DM|D\+|D-|CAN|LVDS|HDMI|MIPI)", name, re.I):
        return "diff"
    if re.search(r"(CLK|XTAL|OSC)", name, re.I):
        return "clk"
    return "lf-signal"


def parse_rot(rot: str | None) -> tuple[float, bool]:
    """Eagle rot 如 'R90' / 'MR90'（M=mirror）。返回 (角度, mirror)。"""
    if not rot:
        return 0.0, False
    mirror = "M" in rot.upper()
    m = re.search(r"R(-?\d+(?:\.\d+)?)", rot.upper())
    return (float(m.group(1)) if m else 0.0), mirror


def parse_eagle(path: Path) -> dict[str, Any]:
    tree = ET.parse(path)
    root = tree.getroot()
    board = root.find(".//board")
    if board is None:
        raise ValueError("未找到 <board>，可能是 .sch 原理图或非法 brd")

    # 板框：plain 里 layer=20(Dimension) 的 wire 的包围盒
    xs: list[float] = []
    ys: list[float] = []
    outline_segs = 0
    plain = board.find("plain")
    if plain is not None:
        for w in plain.findall("wire"):
            if w.get("layer") == "20":
                outline_segs += 1
                for k in ("x1", "x2"):
                    xs.append(float(w.get(k, 0)))
                for k in ("y1", "y2"):
                    ys.append(float(w.get(k, 0)))
    outline = None
    if xs and ys:
        outline = {"x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)}

    # 元件
    components = []
    for el in board.findall(".//elements/element"):
        rot, mirror = parse_rot(el.get("rot"))
        components.append({
            "refdes": el.get("name"),
            "value": el.get("value", ""),
            "footprint": el.get("package", ""),
            "library": el.get("library", ""),
            "x": float(el.get("x", 0)),
            "y": float(el.get("y", 0)),
            "rotation": rot,
            "layer": "bottom" if mirror else "top",
        })

    # 网络
    nets = []
    for sig in board.findall(".//signals/signal"):
        name = sig.get("name", "")
        nodes = []
        for cr in sig.findall("contactref"):
            el = cr.get("element")
            pad = cr.get("pad")
            if el and pad:
                nodes.append(f"{el}.{pad}")
        nets.append({"name": name, "class": guess_net_class(name), "nodes": nodes})

    # 库/封装清单（供选型核对）
    packages = sorted({el["footprint"] for el in components if el["footprint"]})

    return {
        "format": "eagle-xml",
        "eagle_version": root.get("version"),
        "summary": {
            "components": len(components),
            "nets": len(nets),
            "outline_segments": outline_segs,
            "packages": len(packages),
            "layers_used": sorted({c["layer"] for c in components}),
        },
        "board": {"outline_mm": outline},
        "components": components,
        "nets": nets,
        "packages": packages,
    }


def to_partial_ir(parsed: dict[str, Any], name: str) -> dict[str, Any]:
    comps = []
    for c in parsed.get("components", []):
        comps.append({
            "refdes": c["refdes"],
            "type": "unknown",
            "value": c.get("value", ""),
            "footprint": c.get("footprint", ""),
            "placeholder": True,
        })
    nets = []
    for n in parsed.get("nets", []):
        nets.append({
            "name": n["name"],
            "class": n["class"],
            "nodes": n["nodes"],
            "single_ended_ok": len(n["nodes"]) < 2,
        })
    ir: dict[str, Any] = {
        "meta": {"project_name": name, "version": "0.0.1-imported", "units": "mm",
                 "fab": "JLCPCB", "confirmed": False},
        "requirements": {"summary": f"从 {name}.brd 导入的草稿，需人工核对后再设计/制造。",
                         "assumptions": ["元件 type 全为占位，需重新归类与选型",
                                         "网类为启发式猜测，需复核（尤其差分/模拟/RF）"]},
        "components": comps or [{"refdes": "U1", "type": "unknown"}],
        "nets": nets or [{"name": "GND", "class": "gnd", "nodes": [], "single_ended_ok": True}],
    }
    if parsed.get("board", {}).get("outline_mm"):
        ir["board"] = {"outline": parsed["board"]["outline_mm"]}
    return ir


def non_eagle_report(fmt: str, path: Path) -> dict[str, Any]:
    if fmt == "allegro-binary":
        guidance = [
            "Allegro .brd 为二进制专有格式，不自解析。可选路径（按 references/15 能力填补，装全局需用户确认）：",
            "  1) 让用户用 Cadence Extracta 导出 ASCII .alg（需本机装 Allegro），再解析；",
            "  2) 用 FOSS 解析器 Werni2A/OpenAllegroParser（C++17）导出 XML 后解析；",
            "  3) 让用户从 Allegro 导出中性格式（IDF/DXF/ODB++/Gerber）供机械/制造核对；",
            "  4) 让 JLCEDA/EasyEDA 原生导入（若其支持对应中性格式）。",
        ]
    else:
        guidance = [
            "无法识别为 Eagle XML brd。可能是 Allegro/其它专有二进制或损坏文件。",
            "建议：确认来源工具；导出 ASCII/中性格式（.alg/IDF/DXF/ODB++/Gerber/KiCad）后再处理；",
            "或让 JLCEDA 原生导入对应格式。",
        ]
    return {"format": fmt, "path": str(path), "parsed": False, "guidance": guidance}


def main() -> int:
    ap = argparse.ArgumentParser(description="读取 .brd 板文件")
    ap.add_argument("brd", type=Path)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--to-ir", type=Path, help="导出部分 Design IR 到该路径")
    args = ap.parse_args()

    if not args.brd.exists():
        print(f"文件不存在: {args.brd}", file=sys.stderr)
        return 2

    fmt = detect_format(args.brd)
    if fmt != "eagle-xml":
        rep = non_eagle_report(fmt, args.brd)
        if args.json:
            print(json.dumps(rep, ensure_ascii=False, indent=2))
        else:
            print(f"格式: {fmt}（未解析）")
            for g in rep["guidance"]:
                print(g)
        return 0

    try:
        parsed = parse_eagle(args.brd)
    except Exception as exc:
        print(f"Eagle brd 解析失败: {exc}", file=sys.stderr)
        return 1

    if args.to_ir:
        ir = to_partial_ir(parsed, args.brd.stem)
        args.to_ir.write_text(json.dumps(ir, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.json:
        print(json.dumps(parsed, ensure_ascii=False, indent=2))
    else:
        s = parsed["summary"]
        print(f"Eagle .brd 解析成功 (eagle {parsed['eagle_version']})")
        print(f"  元件: {s['components']}  网络: {s['nets']}  板框线段: {s['outline_segments']}  封装种类: {s['packages']}")
        print(f"  层: {s['layers_used']}")
        if parsed['board']['outline_mm']:
            o = parsed['board']['outline_mm']
            print(f"  板框包围盒: {o['w']:.2f} x {o['h']:.2f} mm")
        print(f"  示例元件: {[c['refdes'] for c in parsed['components'][:8]]}")
        print(f"  示例网络: {[n['name'] for n in parsed['nets'][:8]]}")
        if args.to_ir:
            print(f"  已导出部分 IR → {args.to_ir}（confirmed=false，需人工核对 + ir_validate）")
        print("\n提示：导入结果是草稿。优先考虑让 JLCEDA 原生导入；本解析用于预检/摘要/建 IR。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
