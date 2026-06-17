#!/usr/bin/env python3
"""记忆蒸馏助手（见 references/14）。

蒸馏的语义判断由 LLM 做；本脚本提供机械支撑：
  - 统计 L0 条目，按 domain/tags 聚类，给出"可提升/可去重/疑似矛盾"候选。
  - 列出 deprecated/contradicted 条目供剪枝。
  - 重建 INDEX 的 L1 清单部分。

它**不**自动删除或改写记忆——只产出建议报告。请先 `checkpoint.py` 快照 memory/ 再人工/LLM 合并。

用法:
  memory_distill.py --report
  memory_distill.py --rebuild-index   # 重写 INDEX.md 的 L1 清单段（其余段保留）
"""
from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
MEM = HERE.parent / "memory"
L0 = MEM / "L0-episodic"
L1 = MEM / "L1-playbooks"


def load_l0() -> list[dict]:
    items: list[dict] = []
    for p in L0.glob("*.json"):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, list):
            for d in data:
                d["_file"] = str(p)
                items.append(d)
        elif isinstance(data, dict):
            data["_file"] = str(p)
            items.append(data)
    return items


def report() -> int:
    items = load_l0()
    if not items:
        print("L0 为空：暂无可蒸馏内容。")
        return 0

    by_domain: dict[str, list[dict]] = defaultdict(list)
    by_tag: dict[str, list[dict]] = defaultdict(list)
    titles: dict[str, list[str]] = defaultdict(list)
    flagged = []
    for it in items:
        for d in it.get("domain", []) or ["general"]:
            by_domain[d].append(it)
        for t in it.get("tags", []) or []:
            by_tag[t].append(it)
        # 简单去重信号：标题归一化
        norm = re.sub(r"\s+", "", (it.get("title", "")).lower())
        titles[norm].append(it.get("id", it.get("_file", "?")))
        if it.get("status") in ("deprecated", "contradicted"):
            flagged.append(it)

    print(f"=== 记忆蒸馏报告 · L0 条目 {len(items)} ===\n")

    print("[按 domain 聚类]（≥3 条的领域是提升 L1 的候选）")
    for d, lst in sorted(by_domain.items(), key=lambda x: -len(x[1])):
        mark = "  ← 可提升L1" if len(lst) >= 3 else ""
        print(f"  {d}: {len(lst)}{mark}")
    print()

    dupes = {k: v for k, v in titles.items() if len(v) > 1}
    print(f"[疑似重复]（标题归一化后相同，{len(dupes)} 组）")
    for k, v in dupes.items():
        print(f"  {v}")
    if not dupes:
        print("  无")
    print()

    # 疑似矛盾：同 tag 下同时有 positive 与 negative 且文本相近
    print("[疑似矛盾候选]（同 tag 下正负并存，需人工/LLM 裁决）")
    found = False
    for t, lst in by_tag.items():
        vals = {it.get("valence") for it in lst}
        if {"positive", "negative"}.issubset(vals) and len(lst) >= 2:
            ids = [it.get("id", "?") for it in lst]
            print(f"  tag={t}: {ids}")
            found = True
    if not found:
        print("  无")
    print()

    print(f"[待剪枝]（status=deprecated/contradicted，{len(flagged)} 条）")
    for it in flagged:
        print(f"  {it.get('id')} ({it.get('status')})")
    if not flagged:
        print("  无")
    print()

    print("→ 下一步（人工/LLM）：先 checkpoint.py 快照 memory/，再合并重复、裁决矛盾、")
    print("  把稳定跨项目规律提升到 L1（必要时 L2）、归档失效条目、最后 --rebuild-index。")
    return 0


def rebuild_index() -> int:
    rows = []
    domain_kw = {
        "jlceda-control": "lib_Device.search, openDocument, getAllPrimitiveId, autoRouting",
        "bridge": "CDP, anti-throttle, lsof, single-writer, frontmost, 1001",
        "schematic": "边界驱动, 标题块keepout, 禁改库引脚, NC网桩",
        "pcb": "importChanges模态, 修补焊盘net, 原生板框, 机械孔, 自动布线回读",
        "export": "最短导出调用, UTF-8打包, 丝印logo",
    }
    for p in sorted(L1.glob("*.md")):
        name = p.stem
        kw = domain_kw.get(name, "")
        rows.append(f"| {name} | `L1-playbooks/{p.name}` | {kw} |")
    block = "\n".join(rows)
    print("[L1 清单（可粘贴进 INDEX.md 的 L1 表格体）]\n")
    print("| 领域 | 文件 | 关键词 |")
    print("|------|------|--------|")
    print(block)
    print("\n（为安全起见本脚本不自动覆写 INDEX.md，请人工核对后粘贴。）")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="记忆蒸馏助手")
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--rebuild-index", action="store_true")
    args = ap.parse_args()
    if args.rebuild_index:
        return rebuild_index()
    return report()


if __name__ == "__main__":
    raise SystemExit(main())
