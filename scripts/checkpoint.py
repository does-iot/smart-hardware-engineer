#!/usr/bin/env python3
"""受控试验的快照/回滚工具（见 references/16）。

在任何有风险/不确定的写操作前，对 IR（必做）与 JLCEDA 工程（尽量）打快照。
JLCEDA 工程为 .eprj2 文件或目录时直接复制；若工程是 JLCEDA 内部存储无法直接
复制，则在 manifest 里记录"需在 GUI 内另存副本"的提醒，由调用方执行。

用法:
  checkpoint.py create  --label "试验目的" [--ir design.ir.json] [--project /path/to/proj.eprj2] [--store DIR]
  checkpoint.py list     [--store DIR]
  checkpoint.py restore  --id <checkpoint-id> [--store DIR]
  checkpoint.py show      --id <checkpoint-id> [--store DIR]

默认快照库: ./.checkpoints/
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import shutil
import sys
from pathlib import Path

DEFAULT_STORE = Path(".checkpoints")


def now_id() -> str:
    return dt.datetime.now().strftime("%Y%m%d-%H%M%S")


def manifest_path(store: Path) -> Path:
    return store / "manifest.json"


def load_manifest(store: Path) -> list[dict]:
    p = manifest_path(store)
    if p.exists():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []


def save_manifest(store: Path, data: list[dict]) -> None:
    store.mkdir(parents=True, exist_ok=True)
    manifest_path(store).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def cmd_create(args: argparse.Namespace) -> int:
    store: Path = args.store
    cid = now_id()
    snap_dir = store / cid
    snap_dir.mkdir(parents=True, exist_ok=True)
    record: dict = {
        "id": cid,
        "label": args.label,
        "created_at": dt.datetime.now().isoformat(timespec="seconds"),
        "ir": None,
        "project": None,
        "notes": [],
    }

    if args.ir:
        ir = Path(args.ir)
        if ir.exists():
            dst = snap_dir / ir.name
            shutil.copy2(ir, dst)
            record["ir"] = {"src": str(ir), "snapshot": str(dst)}
        else:
            record["notes"].append(f"IR 路径不存在: {ir}")
    else:
        record["notes"].append("未提供 IR；强烈建议对 IR 打快照（设计真相）")

    if args.project:
        proj = Path(args.project)
        if proj.exists():
            dst = snap_dir / proj.name
            try:
                if proj.is_dir():
                    shutil.copytree(proj, dst)
                else:
                    shutil.copy2(proj, dst)
                record["project"] = {"src": str(proj), "snapshot": str(dst)}
            except Exception as exc:
                record["notes"].append(f"工程复制失败({exc})；请在 JLCEDA GUI 内'另存为副本'手动备份。")
        else:
            record["notes"].append(
                f"工程路径不存在或为 JLCEDA 内部存储: {proj}；"
                "请在 GUI 内另存副本，并把副本路径记到本快照。"
            )
    else:
        record["notes"].append("未提供 project；高风险写操作建议同时在 GUI 内另存工程副本。")

    data = load_manifest(store)
    data.append(record)
    save_manifest(store, data)
    print(f"已创建快照 {cid}: {args.label}")
    for n in record["notes"]:
        print(f"  注意: {n}")
    print(f"  位置: {snap_dir}")
    return 0


def cmd_list(args: argparse.Namespace) -> int:
    data = load_manifest(args.store)
    if not data:
        print("（无快照）")
        return 0
    for r in data:
        print(f"{r['id']}  {r['created_at']}  {r.get('label','')}")
        if r.get("ir"):
            print(f"    IR: {r['ir']['src']}")
        if r.get("project"):
            print(f"    工程: {r['project']['src']}")
    return 0


def find(store: Path, cid: str) -> dict | None:
    for r in load_manifest(store):
        if r["id"] == cid:
            return r
    return None


def cmd_show(args: argparse.Namespace) -> int:
    r = find(args.store, args.id)
    if not r:
        print(f"未找到快照 {args.id}", file=sys.stderr)
        return 1
    print(json.dumps(r, ensure_ascii=False, indent=2))
    return 0


def cmd_restore(args: argparse.Namespace) -> int:
    r = find(args.store, args.id)
    if not r:
        print(f"未找到快照 {args.id}", file=sys.stderr)
        return 1
    restored = []
    if r.get("ir"):
        src = Path(r["ir"]["snapshot"])
        dst = Path(r["ir"]["src"])
        if src.exists():
            shutil.copy2(src, dst)
            restored.append(f"IR → {dst}")
    if r.get("project"):
        src = Path(r["project"]["snapshot"])
        dst = Path(r["project"]["src"])
        if src.exists():
            print(f"提示: 工程回滚可能需要先关闭 JLCEDA 中的该工程。")
            try:
                if src.is_dir():
                    if dst.exists():
                        shutil.rmtree(dst)
                    shutil.copytree(src, dst)
                else:
                    shutil.copy2(src, dst)
                restored.append(f"工程 → {dst}")
            except Exception as exc:
                print(f"工程回滚失败({exc})；请手动从 {src} 恢复。", file=sys.stderr)
    if restored:
        print("已回滚:")
        for x in restored:
            print(f"  - {x}")
    else:
        print("该快照没有可自动回滚的内容（可能需要 GUI 内手动恢复工程副本）。")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="受控试验快照/回滚")
    ap.add_argument("--store", type=Path, default=DEFAULT_STORE)
    sub = ap.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("create")
    c.add_argument("--label", required=True)
    c.add_argument("--ir")
    c.add_argument("--project")
    c.set_defaults(func=cmd_create)

    c = sub.add_parser("list")
    c.set_defaults(func=cmd_list)

    c = sub.add_parser("show")
    c.add_argument("--id", required=True)
    c.set_defaults(func=cmd_show)

    c = sub.add_parser("restore")
    c.add_argument("--id", required=True)
    c.set_defaults(func=cmd_restore)

    args = ap.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
