#!/usr/bin/env python3
"""验证门运行器（编排 Gate 检查，见 references/10）。

离线门（Gate-1）直接由本脚本执行；在线门（Gate-2..7）需要 JLCEDA 实时数据，
本脚本打印该门的判据清单与所需手段，由 agent 用扩展API/MCP取数后逐项核对，
并可把结果以 --record 写回一个 gate 报告 JSON。

用法:
  verify_design.py --ir design.ir.json --gate 1
  verify_design.py --ir design.ir.json --gate 6 --exports-dir out/   # 检查导出文件存在性
  verify_design.py --ir design.ir.json --all                          # 跑所有可离线检查 + 打印在线门清单
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

GATES = {
    1: {
        "name": "IR 校验",
        "mode": "offline",
        "acceptance": "ir_validate.py 0 error；warning 每条有理由或显式豁免",
    },
    2: {
        "name": "原理图(ERC + 版面)",
        "mode": "online",
        "手段": ["SCH_Drc(ERC)", "sch_PrimitiveComponent.getAll/sch_PrimitiveWire.getAll 回读连通性", "GUI 截图复核版面"],
        "acceptance": "ERC 干净；连通性与 IR 一致；版面无重叠/越界（不压标题块/明细表/板边）",
    },
    3: {
        "name": "PCB 规划",
        "mode": "online",
        "手段": ["importChanges→点'应用修改'", "核对元件/焊盘计数", "pcb_Net.getNetlist() 的 pinInfoMap 全部填充"],
        "acceptance": "导入元件/网数与 IR 一致；无空 net 焊盘（或已修补并记风险）；板框/叠层/规则/网类齐备",
    },
    4: {
        "name": "布局(placement DRC)",
        "mode": "online",
        "手段": ["pcb_Drc.check（必要时读 GUI DRC 面板）", "截图"],
        "acceptance": "无元件/焊盘重叠；keepout/板边清；机械锚点就位",
    },
    5: {
        "name": "布线(DRC + 0 未布线)",
        "mode": "online",
        "手段": ["保存→统计 pcb_PrimitiveLine/pcb_PrimitiveVia→重跑 pcb_Drc.check（不信 autoroute toast）"],
        "acceptance": "DRC 0 错；0 未布线（或某网有据豁免）",
    },
    6: {
        "name": "制造(Gerber/BOM/CPL + 丝印)",
        "mode": "mixed",
        "手段": ["最短调用导出", "Gerber 预览", "丝印复检", "manifest 记录每个产物"],
        "acceptance": "Gerber/钻孔/BOM/CPL 生成且一致；丝印不压焊盘/过孔/板边/Pin1/极性",
    },
    7: {
        "name": "固件(编译 + 基本验证)",
        "mode": "online",
        "手段": ["工具链编译", "基本调试/烧录"],
        "acceptance": "编译 0 错 + 基本功能验证",
    },
}


def run_gate1(ir: Path) -> dict:
    proc = subprocess.run(
        [sys.executable, str(HERE / "ir_validate.py"), str(ir), "--json"],
        capture_output=True, text=True,
    )
    try:
        report = json.loads(proc.stdout)
    except Exception:
        report = {"ok": False, "errors": [proc.stdout + proc.stderr], "warnings": [], "info": []}
    return report


def check_exports(exports_dir: Path, ir: Path) -> dict:
    want = []
    try:
        irj = json.loads(ir.read_text(encoding="utf-8"))
        want = (irj.get("manufacturing") or {}).get("exports") or ["gerber", "drill", "bom", "cpl"]
    except Exception:
        want = ["gerber", "drill", "bom", "cpl"]
    found = {}
    if exports_dir.exists():
        names = [p.name.lower() for p in exports_dir.rglob("*")]
        blob = " ".join(names)
        for w in want:
            key = {"gerber": "gerber", "drill": "drill", "bom": "bom", "cpl": "cpl"}.get(w, w)
            # 宽松匹配：文件名包含关键字，或 gerber 常见后缀
            hit = key in blob or (w == "gerber" and any(n.endswith((".gbr", ".gm1", ".zip")) for n in names))
            found[w] = bool(hit)
    else:
        found = {w: False for w in want}
    return {"exports_dir": str(exports_dir), "expected": want, "found": found}


def print_online_gate(g: int) -> None:
    info = GATES[g]
    print(f"\n=== Gate-{g} · {info['name']} （{info['mode']}）===")
    for h in info.get("手段", []):
        print(f"  手段: {h}")
    print(f"  通过判据: {info['acceptance']}")
    print("  → 用扩展API/MCP取实时数据后逐项核对；高风险门(5/6)建议用子代理独立复核。")


def main() -> int:
    ap = argparse.ArgumentParser(description="验证门运行器")
    ap.add_argument("--ir", type=Path, required=True)
    ap.add_argument("--gate", type=int, choices=sorted(GATES))
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--exports-dir", type=Path)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    result: dict = {}

    gates = sorted(GATES) if args.all else ([args.gate] if args.gate else [1])
    for g in gates:
        if g == 1:
            r = run_gate1(args.ir)
            result["gate1"] = r
            if not args.json:
                status = "通过" if r.get("ok") else "未通过"
                print(f"=== Gate-1 · IR 校验 === {status}  "
                      f"(error={len(r.get('errors',[]))}, warning={len(r.get('warnings',[]))})")
                for e in r.get("errors", []):
                    print(f"  ❌ {e}")
        elif g == 6 and args.exports_dir:
            r = check_exports(args.exports_dir, args.ir)
            result["gate6_exports"] = r
            if not args.json:
                print_online_gate(6)
                print("  导出文件存在性:")
                for k, v in r["found"].items():
                    print(f"    {k}: {'✅' if v else '❌ 缺失'}")
        else:
            if not args.json:
                print_online_gate(g)

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))

    # 退出码：仅当 Gate-1 跑了且未过时为 1
    if "gate1" in result and not result["gate1"].get("ok"):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
