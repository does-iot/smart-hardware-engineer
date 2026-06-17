# 18 · 读取 .brd 板文件（输入适配器）

读取既有 `.brd` PCB 文件 → 结构化摘要 / 部分 Design IR，用于预检、复用、迁移到 JLCEDA。

> `.brd` 不是单一格式！先**判别来源工具**再决定路径。常见两类：
> - **Eagle .brd**（CadSoft/Autodesk，v6+ 为 **XML**）→ 可直接解析。
> - **Allegro .brd**（Cadence，**二进制专有**）→ 不自解析，走转换/FOSS 解析器。

## 1. 工具：`scripts/brd_reader.py`

```bash
python3 scripts/brd_reader.py board.brd [--json] [--to-ir out.ir.json]
```

- 自动判别格式（XML vs 二进制）。
- **Eagle XML**：解析 板框(Dimension 层 20 线段包围盒)、元件(`refdes/package/value/x/y/rot/层`，含 mirror→bottom)、网络(`signal`→`contactref` 节点 `refdes.pad`)、封装清单；可 `--to-ir` 导出部分 IR（`confirmed=false`）。
- **Allegro/二进制/未知**：不解析，输出处理路径建议（见 §3）。

## 2. Eagle .brd（XML）解析要点

| Eagle 元素 | 含义 | 映射到 IR |
|-----------|------|-----------|
| `<plain><wire layer="20">` | 板框(Dimension) | `board.outline`(包围盒) |
| `<elements><element>` | 元件实例 `name/package/value/x/y/rot` | `components[]`(refdes/footprint/value/placement) |
| `rot="MR90"` | M=mirror(底层)，R=角度 | `placement.layer=bottom`, `rotation` |
| `<signals><signal>` | 网络 | `nets[]` |
| `<contactref element pad>` | 网络节点 | `nodes: ["U1.7", ...]` |
| `<libraries>` | 封装库 | `packages` 清单(供选型核对) |

网类(`class`)由网名启发式猜测（`GND→gnd`、`VCC/VDD/+3V3→power`、`USB/D±→diff`、`CLK→clk`，其余 `lf-signal`）——**必须人工复核**。

## 3. Allegro .brd（二进制）路径

不自解析二进制。按 `15-capability-self-extension.md` 选择（装全局/外部工具前用户确认）：
1. **Cadence Extracta**：本机装了 Allegro 时，`extracta` 把 `.brd`→ASCII `.alg`，再解析。
2. **FOSS 解析器** `Werni2A/OpenAllegroParser`（C++17）：解析 Allegro 二进制并可导出 XML。
3. **中性格式**：让用户从 Allegro 导出 IDF/DXF/ODB++/Gerber 供机械/制造核对。
4. **JLCEDA 原生导入**：若 JLCEDA/EasyEDA 支持对应中性格式则直接导入。

## 4. 导入结果是"草稿"

`--to-ir` 产出的 IR `confirmed=false`、元件 `type` 全为占位、网类为猜测。进入设计/制造前必须：
- 人工归类元件 type 并选型（`06`）。
- 复核网类（尤其差分/模拟/RF/高流）。
- 用 `ir_validate`(Gate-1) 校验；再 Gate-0 用户确认。

## 5. 典型用途

- **预检/摘要**：快速看清一块来路不明的板有多少元件/网络/层/板框尺寸。
- **迁移**：把 Eagle 板迁到 JLCEDA —— 优先让 JLCEDA 原生导入 Eagle；本解析用于建 IR、核对、补差异。
- **复用**：从既有板提取布局/网络作为新设计起点。

## 6. 常见错误

- **假设所有 .brd 都是 Eagle**：碰到 Allegro 二进制会乱码；务必先判别格式。
- **信任启发式网类**：差分对、AGND/DGND、RF 网必须人工确认。
- **跳过 JLCEDA 原生导入**：能让 JLCEDA 直接导入就别从解析结果重建，原生导入更完整（保留封装/规则/铜箔）。
- **忽略单位**：Eagle 内部单位与显示单位需确认（解析按 mm 处理坐标，跨工具迁移时复核比例）。
