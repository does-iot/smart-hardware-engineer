#!/usr/bin/env python3
"""导入 PDF 原理图 → 抽取证据 + 草稿 IR（见 references/17）。

PDF 原理图导入是"原理图数字化(schematic digitization)"，本质不完美，所以本适配器
产出的是**带证据与置信度的草稿**，必须经人工/视觉确认 + ir_validate 后才能进入驱动。

两层策略：
  Tier-1（本脚本 + Codex 多模态推理）：
    - 矢量 PDF：用 PyMuPDF 抽取文本(位号/网标/值候选) + 矢量线段(导线候选) + 内嵌图像；
    - 渲染每页 PNG，交给 Codex 的视觉能力重建 components/nets（在 skill 工作流里完成）；
    - 输出 ingest 报告 + 草稿 IR 骨架（位号→占位元件；网络待视觉/人工补全）。
  Tier-2（更高精度，按需安装，见 references/15）：
    - SINA（YOLOv11 元件检测 + CCL 连通 + OCR + VLM，~96% 网表精度）等开源工具。

依赖（可选，缺失则降级）：PyMuPDF(fitz) 优先；其次 pdfplumber；再次 pdftotext/pdftoppm CLI。

用法:
  pdf_schematic_ingest.py schematic.pdf --out out_dir/ [--render-dpi 200] [--json]
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

REFDES_RE = re.compile(r"^[A-Z]{1,3}\d{1,4}$")           # U1, R12, C3, J2, SW1
NET_RE = re.compile(r"^(A?GND|D?GND|VSS|VCC|VDD|VBUS|VBAT|VIN|[+]?\d+V\d*|3V3|5V|1V8|"
                    r"I2C_\w+|SPI_\w+|UART_\w+|USB_\w+|SW\w*|RST|NRST|BOOT\d?|SCL|SDA|"
                    r"TX|RX|MISO|MOSI|SCK|CS|CLK|XTAL\w*|EN|FB)$", re.I)
VALUE_RE = re.compile(r"^\d+(\.\d+)?\s?(k|K|M|R|Ω|ohm|nF|uF|µF|pF|mH|uH|µH|V|A|mA|%)\b")


def load_backend():
    try:
        import fitz  # PyMuPDF
        return "pymupdf", fitz
    except Exception:
        pass
    try:
        import pdfplumber  # type: ignore
        return "pdfplumber", pdfplumber
    except Exception:
        pass
    return "cli", None


def classify_token(t: str) -> str | None:
    t = t.strip()
    if not t or len(t) > 24:
        return None
    if REFDES_RE.match(t):
        return "refdes"
    if NET_RE.match(t):
        return "net"
    if VALUE_RE.match(t):
        return "value"
    return None


def extract_pymupdf(fitz, pdf: Path, out: Path, dpi: int) -> dict[str, Any]:
    doc = fitz.open(pdf)
    pages = []
    tokens: dict[str, list[str]] = {"refdes": [], "net": [], "value": []}
    renders = []
    for i, page in enumerate(doc):
        words = [w[4] for w in page.get_text("words")]
        drawings = page.get_drawings()
        line_segs = sum(1 for d in drawings for it in d.get("items", []) if it[0] in ("l", "re"))
        images = page.get_images(full=True)
        is_vector = len(words) > 5 and line_segs > 5 and len(images) <= 2
        for w in words:
            k = classify_token(w)
            if k:
                tokens[k].append(w)
        # 渲染 PNG 供视觉/SINA
        try:
            pix = page.get_pixmap(dpi=dpi)
            rp = out / f"page_{i+1:02d}.png"
            pix.save(rp)
            renders.append(str(rp))
        except Exception:
            pass
        pages.append({"page": i + 1, "words": len(words), "line_segments": line_segs,
                      "images": len(images), "kind": "vector" if is_vector else "raster/scanned"})
    for k in tokens:
        tokens[k] = sorted(set(tokens[k]))
    return {"backend": "pymupdf", "pages": pages, "tokens": tokens, "renders": renders}


def extract_pdfplumber(pdfplumber, pdf: Path) -> dict[str, Any]:
    tokens: dict[str, list[str]] = {"refdes": [], "net": [], "value": []}
    pages = []
    with pdfplumber.open(str(pdf)) as doc:
        for i, page in enumerate(doc.pages):
            words = [w["text"] for w in page.extract_words()]
            for w in words:
                k = classify_token(w)
                if k:
                    tokens[k].append(w)
            pages.append({"page": i + 1, "words": len(words),
                          "kind": "vector" if len(words) > 5 else "raster/scanned"})
    for k in tokens:
        tokens[k] = sorted(set(tokens[k]))
    return {"backend": "pdfplumber", "pages": pages, "tokens": tokens, "renders": []}


def extract_cli(pdf: Path, out: Path, dpi: int) -> dict[str, Any]:
    tokens: dict[str, list[str]] = {"refdes": [], "net": [], "value": []}
    renders = []
    text = ""
    if shutil.which("pdftotext"):
        r = subprocess.run(["pdftotext", "-layout", str(pdf), "-"], capture_output=True, text=True)
        text = r.stdout
    for tok in re.split(r"\s+", text):
        k = classify_token(tok)
        if k:
            tokens[k].append(tok)
    if shutil.which("pdftoppm"):
        prefix = out / "page"
        subprocess.run(["pdftoppm", "-png", "-r", str(dpi), str(pdf), str(prefix)], capture_output=True)
        renders = [str(p) for p in sorted(out.glob("page*.png"))]
    for k in tokens:
        tokens[k] = sorted(set(tokens[k]))
    note = None
    if not text and not renders:
        note = ("未安装 PyMuPDF/pdfplumber，且无 pdftotext/pdftoppm。"
                "建议 pip install pymupdf（按 references/15 能力填补），或安装 poppler-utils。")
    return {"backend": "cli", "pages": [], "tokens": tokens, "renders": renders, "note": note}


def draft_ir(extract: dict[str, Any], name: str) -> dict[str, Any]:
    refs = extract["tokens"]["refdes"]
    nets = extract["tokens"]["net"]
    comps = [{"refdes": r, "type": "unknown", "placeholder": True} for r in refs] or \
            [{"refdes": "U1", "type": "unknown", "placeholder": True}]
    net_items = [{"name": n, "class": "gnd" if re.match(r"A?GND|VSS", n, re.I) else
                  ("power" if re.match(r"V|[+]?\d+V|3V3|5V", n, re.I) else "lf-signal"),
                  "nodes": [], "single_ended_ok": True} for n in nets]
    if not net_items:
        net_items = [{"name": "GND", "class": "gnd", "nodes": [], "single_ended_ok": True}]
    return {
        "meta": {"project_name": name, "version": "0.0.1-pdf-import", "units": "mm",
                 "fab": "JLCPCB", "confirmed": False,
                 "import_evidence": {"source": f"{name}.pdf", "refdes_found": len(refs),
                                     "nets_found": len(nets), "renders": extract.get("renders", [])}},
        "requirements": {"summary": f"从 {name}.pdf 原理图 OCR/抽取的草稿，连接关系待视觉/人工补全。",
                         "assumptions": ["位号来自文本抽取，可能漏检/误检",
                                         "网络节点(nodes)为空：需用页面渲染图 + 视觉重建逐一连线",
                                         "所有元件 type 为占位，需归类与选型"]},
        "components": comps,
        "nets": net_items,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="导入 PDF 原理图 → 草稿 IR + 证据")
    ap.add_argument("pdf", type=Path)
    ap.add_argument("--out", type=Path, default=Path("pdf_ingest_out"))
    ap.add_argument("--render-dpi", type=int, default=200)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    if not args.pdf.exists():
        print(f"文件不存在: {args.pdf}", file=sys.stderr)
        return 2
    args.out.mkdir(parents=True, exist_ok=True)

    backend, mod = load_backend()
    if backend == "pymupdf":
        extract = extract_pymupdf(mod, args.pdf, args.out, args.render_dpi)
    elif backend == "pdfplumber":
        extract = extract_pdfplumber(mod, args.pdf)
    else:
        extract = extract_cli(args.pdf, args.out, args.render_dpi)

    ir = draft_ir(extract, args.pdf.stem)
    ir_path = args.out / f"{args.pdf.stem}.draft.ir.json"
    ir_path.write_text(json.dumps(ir, ensure_ascii=False, indent=2), encoding="utf-8")
    report_path = args.out / "ingest_report.json"
    report_path.write_text(json.dumps({"backend": backend, **extract}, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.json:
        print(json.dumps({"backend": backend, "extract": extract, "draft_ir": str(ir_path)},
                         ensure_ascii=False, indent=2))
    else:
        print(f"PDF 原理图导入 · backend={backend}")
        if extract.get("note"):
            print(f"  注意: {extract['note']}")
        for p in extract.get("pages", []):
            print(f"  page {p['page']}: {p.get('kind')} (words={p.get('words')})")
        t = extract["tokens"]
        print(f"  抽取: 位号 {len(t['refdes'])} 个, 网标 {len(t['net'])} 个, 值 {len(t['value'])} 个")
        print(f"  位号样例: {t['refdes'][:10]}")
        print(f"  网标样例: {t['net'][:10]}")
        if extract.get("renders"):
            print(f"  页面渲染: {len(extract['renders'])} 张 PNG（供视觉/SINA 重建连接）")
        print(f"  草稿 IR → {ir_path}")
        print(f"  证据报告 → {report_path}")
        print("\n下一步（在 skill 工作流里）：用渲染图做视觉重建补全 nets.nodes，")
        print("人工确认低置信处，再 ir_validate(Gate-1)。需要更高精度可按 references/15 安装 SINA。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
