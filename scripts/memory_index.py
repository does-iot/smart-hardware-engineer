#!/usr/bin/env python3
"""记忆检索（运行前重载，见 references/14）。

跨 L0/L1/L2 与可选的旧记忆目录做关键词检索，按命中度排序，返回最相关片段。
轻量实现：无外部依赖，按词频 + 层级权重打分。L2/L1 优先于 L0。

用法:
  memory_index.py --query "fps01 bridge autoroute"
  memory_index.py --query "gerber" --top 5
  memory_index.py --query "bridge" --also ~/.codex/memories
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
MEM = HERE.parent / "memory"
LAYER_WEIGHT = {"L2": 3.0, "L1": 2.0, "L0": 1.0, "?": 1.0}


def layer_of(path: Path) -> str:
    s = str(path)
    if "L2-principles" in s:
        return "L2"
    if "L1-playbooks" in s:
        return "L1"
    if "L0-episodic" in s:
        return "L0"
    return "?"


def iter_files(roots: list[Path]):
    for root in roots:
        if not root.exists():
            continue
        for p in root.rglob("*"):
            if p.is_file() and p.suffix.lower() in (".md", ".json", ".txt"):
                yield p


def split_blocks(path: Path) -> list[tuple[str, str]]:
    """返回 [(锚, 文本)]。md 按二级标题切块；json/txt 整文件一块。"""
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        return []
    if path.suffix.lower() == ".md":
        blocks: list[tuple[str, str]] = []
        cur_anchor = path.name
        buf: list[str] = []
        for line in text.splitlines():
            if line.startswith("## "):
                if buf:
                    blocks.append((cur_anchor, "\n".join(buf)))
                cur_anchor = line[3:].strip()
                buf = [line]
            else:
                buf.append(line)
        if buf:
            blocks.append((cur_anchor, "\n".join(buf)))
        return blocks or [(path.name, text)]
    return [(path.name, text)]


def score(text: str, terms: list[str]) -> int:
    low = text.lower()
    s = 0
    for t in terms:
        s += low.count(t.lower())
    return s


def main() -> int:
    ap = argparse.ArgumentParser(description="记忆检索")
    ap.add_argument("--query", required=True)
    ap.add_argument("--top", type=int, default=6)
    ap.add_argument("--also", action="append", default=[], help="额外检索目录（如 ~/.codex/memories）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    terms = [t for t in re.split(r"\s+", args.query.strip()) if t]
    roots = [MEM] + [Path(p).expanduser() for p in args.also]

    hits = []
    for path in iter_files(roots):
        for anchor, block in split_blocks(path):
            sc = score(block, terms)
            if sc <= 0:
                continue
            lyr = layer_of(path)
            weighted = sc * LAYER_WEIGHT.get(lyr, 1.0)
            snippet = " ".join(block.split())[:280]
            hits.append({
                "layer": lyr,
                "score": round(weighted, 2),
                "raw": sc,
                "file": str(path),
                "anchor": anchor,
                "snippet": snippet,
            })

    hits.sort(key=lambda h: h["score"], reverse=True)
    hits = hits[: args.top]

    if args.json:
        print(json.dumps(hits, ensure_ascii=False, indent=2))
    else:
        if not hits:
            print(f"未命中: {args.query}（按正常发现流程继续）")
            return 0
        print(f"记忆重载 · query={args.query!r} · 命中 {len(hits)} 条（已按相关度+层级排序）\n")
        for i, h in enumerate(hits, 1):
            print(f"[{i}] ({h['layer']} score={h['score']}) {h['anchor']}")
            print(f"     {h['file']}")
            print(f"     {h['snippet']}")
            print()
        print("→ 把最相关 1–3 条当作工作约束；实质影响决策的在总结里说明。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
