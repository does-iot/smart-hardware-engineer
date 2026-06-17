# 17 · 导入 PDF 原理图（输入适配器）

把一份 PDF 原理图变成本 skill 的 Design IR，再走统一的"校验→确认→驱动"管线。

> 关键认知：PDF→网表属于"原理图数字化(schematic digitization)"，**本质不完美**。
> 适配器产出的是**带证据与置信度的草稿**，必须经视觉/人工确认 + `ir_validate`(Gate-1) 后才能驱动 JLCEDA。
> 绝不把抽取结果当成"已确认设计"。

## 1. 在工作流中的位置

```
PDF 原理图 ──(本适配器)──> 草稿 IR + 证据(渲染图/文本token)
                              │  视觉重建 + 人工确认(补全 nets.nodes / 归类元件)
                              ▼
                          ir_validate(Gate-1) ──> Gate-0 用户确认 ──> 驱动落 JLCEDA
```

也就是说：PDF 导入只替换了"需求→架构→IR"前半段的一部分，后续门与驱动完全复用。

## 2. 工具：`scripts/pdf_schematic_ingest.py`

```bash
python3 scripts/pdf_schematic_ingest.py schematic.pdf --out out/ [--render-dpi 200] [--json]
```

它做三件事：
1. **判别矢量/扫描**：矢量 PDF 有可抽取文本与线段；扫描件主要是图像（走 OCR/视觉）。
2. **抽取证据**：文本 token 分类为 位号(`U1/R3/C10`)、网标(`GND/+3V3/USB_DP/...`)、值(`10k/100nF`)；矢量线段作为导线候选；渲染每页 PNG。
3. **产出草稿 IR**：位号→占位元件；网标→网络（`nodes` 暂空，待补全）；写 `out/ingest_report.json` 与 `out/<name>.draft.ir.json`。

后端按可用性自动降级：**PyMuPDF(fitz)** → **pdfplumber** → **pdftotext/pdftoppm(poppler) CLI**。都没有时给出安装提示（按 `15-capability-self-extension.md` 填补，如 `pip install pymupdf`）。

## 3. 两层精度策略

### Tier-1：本适配器 + Codex 多模态重建（默认）
草稿 IR 的 `nets.nodes` 多为空——**连接关系**是难点。用 `out/page_*.png` 渲染图交给 Codex 的视觉能力：逐个识别元件引脚与导线走向，把 `refdes.pin` 填进对应网络，低置信处显式标注待人工确认。这一步在 skill 工作流里完成，不在脚本里。

### Tier-2：安装专用工具（更高精度，按需）
精度要求高或图纸复杂时，按能力填补协议安装开源数字化工具，例如 **SINA**（YOLOv11 元件检测 + CCL 连通性 + OCR + VLM 指派位号，公开报告 ~96% 网表精度）。其输出网表再转成本 IR。安装到全局需用户确认。

## 4. 复核清单（进入 Gate-1 前必过）

- 位号无明显漏检（对照渲染图目测器件数量）。
- 每个网络的 `nodes` 已补全为真实 `refdes.pin`；关键网（电源/地/时钟/差分/模拟）尤其要核对。
- 网类(`class`)复核：抽取阶段是启发式猜测，差分/模拟/RF 易错。
- 元件 `type`/`value`/封装从占位改为真实归类，进入选型（`06`）。
- 电源树与去耦能从图中还原（`04`/`05`）。
- 不确定处宁可标 `single_ended_ok` 或留待人工，也不要臆造连接。

## 5. 常见错误

- **把草稿当定稿**：跳过视觉重建/人工确认直接驱动 → 连接全错。
- **OCR 误读**：`0/O`、`1/I/l`、`B/8`、下标混淆；位号/网名要交叉核对。
- **扫描件当矢量处理**：扫描件文本抽取近乎为空，必须走渲染图 + 视觉/OCR。
- **忽略多页/分区**：大原理图常多页，跨页网标(port)要合并同名网络。
- **丢失隐含连接**：电源/地常以符号(power flag)表示而非连线，视觉重建时要补。

## 6. 备选：让 JLCEDA 原生导入
若 PDF 来自某 EDA 的可导出工程，优先索取其原生/中性工程（Eagle/Altium/KiCad/网表）让 JLCEDA 原生导入，比从 PDF 反推可靠得多。PDF 导入用于"只有 PDF"的场景。
