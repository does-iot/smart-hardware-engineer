# 22 · 自动布局 + 高层封装（本地计算，减 token）

> 核心理念：**机械重复、要算坐标/要发很多条命令的活，全部本地代码算**；模型端只
> "想核心参数"。she-mcp 把这些封装成**一次工具调用**：本地算几何 → 经网关并发下发原语
> → 回读 → 只回**紧凑摘要**（不回吐成百上千坐标）。增效率、减 token。
>
> 实现：`she-mcp/src/layout.ts`（原理图布局规划器）+ `she-mcp/src/geometry.ts`（PCB 几何）
> + `she-mcp/src/composites.ts`（高层工具编排）。布局/几何是**纯函数**，可离线复现、零随机。

## 1. 痛点与对策

| 痛点 | 旧做法（费 token / 易错） | 新做法（本地封装） |
|------|--------------------------|--------------------|
| 原理图部件与**图框/标题块重叠**、跑到框外、杂乱 | 模型逐个想坐标、反复试 | `jlceda_sch_autoPlace`：分区+网格+避 keepout，一次落图 |
| 画板框（圆/圆角/86 盒…）每次让模型推顶点 | 模型算弧/顶点，易错 | `jlceda_pcb_boardOutline`：给形状+尺寸，本地算多边形+孔 |
| GND 缝合/铺铜打孔几十上百过孔 | 模型发几十条 createVia | `jlceda_pcb_viaStitch`：本地算阵列，一次下发 |
| 一堆 LCSC 逐个在线搜（慢、阻塞） | N 次 lib.search | `jlceda_lib_resolveBom`：批量取+缓存，1 次搞定 |
| 导出 Gerber/CPL/BOM/网表分开点 | 4~5 次调用 | `jlceda_mfg_exportAll`：一键全导 |

## 2. 原理图自动布局 `jlceda_sch_autoPlace`

**模型只给核心参数**，本地算坐标并落图：

```jsonc
{
  "components": [
    {"refdes":"U1","role":"mcu","lcsc":"C8734"},      // 新建：给 lcsc(需先 resolveBom 缓存)或 searchItem
    {"refdes":"U2","role":"ldo","lcsc":"C6186"},
    {"refdes":"J1","role":"usb"},
    {"refdes":"C1","role":"cap","primitiveId":"e123"} // 重排已有：给 primitiveId
  ],
  "sheet":"A4"            // A4/A3/A2/A1/A0；可选 orientation/margin/gap
}
```

**算法（业界通行：按信号流分功能区 + 网格 + 溢出分页）**：
1. 图纸预设 → 可用区 = 去边距，再扣 **标题块/图框 keepout**（默认右下角）。
2. 可用区按**功能分区**互不重叠铺满：`power`(左) → `core`(主控,中) → `analog`/`rf`(中右) → `io`(右) → `misc`(无源,底部整条带)。
3. 器件按 **role** 入区（缺省按位号前缀猜：U→mcu, J/P→connector, R/C→passive, Y→crystal…）。
4. 每区**网格摆放**，cell 间留 gap → **天然不重叠、不越界**；大件(MCU)占大格。
5. 某页放不下 → **自动分页**（多页时需先 `jlceda_dmt_createSchematicPage` 建页、切过去，再 `page=N` 重调）。

**返回紧凑摘要**：`{sheet, pages, byZone, placed, failures, unplaced, zones}`（`verbose:true` 才回每件坐标）。

**关键校准（`// TODO(verify-live)`）**：JLCEDA 真实图纸的坐标单位/原点/图框尺寸需首次接入时核对。
最稳做法：先回读当前页边界（`dmt_Schematic.getCurrentSchematicPageInfo`），把 `{x,y,w,h}` 作 `pageRect`
传进来覆盖预设；标题块若位置不同，用 `keepouts` 覆盖。规划逻辑无需改。

**角色→分区表**（节选，全表见 `layout.ts ROLE_ZONE`）：
`mcu/soc/fpga/clock/crystal/debug/flash → core`；`ldo/buck/pmic/battery/tvs/fuse/inductor → power`；
`opamp/adc/dac/sensor/afe/reference → analog`；`antenna/wifi/ble/lora/gps → rf`；
`usb/header/jack/led/button/switch → io`；`res/cap/diode/mosfet → misc`。

## 3. 常见板框 `jlceda_pcb_boardOutline`

```jsonc
{ "shape":"rounded", "w":80, "h":60, "r":8,
  "mountingHoles": { "pattern":"corners", "margin":4, "d":3.2 } }
```

- **形状**：`rect`（原生矩形快捷）、`rounded`(w,h,r)、`circle`(d)、`obround`(w,h)、`box86`（中国 86 型墙盒 86×86 圆角5）、`poly`(points)。
- 曲线用**足够密的折线近似**（稳健、板框/布线器兼容，不依赖不确定的弧段语法）。
- 落图：矩形且无偏移 → 原生 `pcb.setOutlineRect`；其余 → 新原语 **`pcb.createOutline`**（顶点→`createPolygon`+polyline，失败自动回退**逐边线段**闭合）。
- **机械孔阵列** `mountingHoles.pattern`：`corners`(四角) / `row`(单排) / `circle`(圆周 bolt circle) / `box86`(标准两孔，竖直间距 60.3, 孔 4mm)。

## 4. 其余高层封装

| 工具 | 模型给的核心参数 | 本地做的事 |
|------|------------------|-----------|
| `jlceda_pcb_arrange` | `{components:[{primitiveId}], area:{x,y,w,h}, cell?}` | 网格算坐标 → 批量移动已有器件 |
| `jlceda_pcb_viaStitch` | `{net:"GND", bbox:{w,h}, pitch?}` | viaGrid 算阵列(可避 keepout) → 批量 createVia（上限 max 防失控） |
| `jlceda_pcb_copperPour` | `{net:"GND", layer, bbox\|vertices, clearance?}` | 板框内缩 clearance 算边界 → 新原语 `pcb.copperArea`(铺铜 API best-effort，见 TODO) |
| `jlceda_lib_resolveBom` | `{lcscIds:[...]}` 或 `{bom:[{lcsc}]}` | 查缓存→未命中**一次**批量 `lib.getByLcsc`→写缓存。N 次在线搜并为 1 次 |
| `jlceda_mfg_exportAll` | `{prefix}` | 并发导出 Gerber+CPL+BOM+网表(+DXF)，统一前缀 |
| `jlceda_pcb_applyRules` | `{netClasses:[{name,nets}], diffPairs:[{name,positiveNet,negativeNet}]}` | 批量建网类/差分对 |

**典型流水（最省 token）**：`resolveBom`(一次缓存全 BOM) → `autoPlace`(一次布原理图) → 连线/ERC →
`importChanges` → `boardOutline`(板框+孔) → `arrange`(粗摆) → 布线 → `viaStitch`+`copperPour`(GND) →
`applyRules` → `exportAll`。每步模型只给少量核心参数。

## 5. 新增原语 op（扩展侧 handlers）

- **`pcb.createOutline`** `{vertices|sourceArray, layer?, lineWidth?, net?}`：任意形状板框；
  优先 `createPolygon`→polyline，失败回退逐边 `createLine` 闭合；回读 polyline/line 计数。
- **`pcb.copperArea`** `{net, layer, vertices, clearance?}`：铺铜/填充区；
  依次尝试 `pcb_PrimitiveRegion/Fill/CopperArea/SolidRegion.create`，全失败抛清晰错误便于回填。
  `// TODO(verify-live)`：铺铜区确切 API 名随版本变，首次接入用 `jlceda_eval` 探测后回填该 handler。

> OPS 现为 66 条（原 64 + createOutline + copperArea）；扩展 HANDLERS 一一对应。
> 复合工具（autoPlace/boardOutline/arrange/viaStitch/copperPour/resolveBom/exportAll/applyRules）是
> **she-mcp 本地工具**（op=null），不进 OPS、不进扩展——它们**编排**上面的原语。

## 6. 参考（grounded）

- KiCad **parts-placer**（成组按质心保形摆放）：https://github.com/snhobbs/kicad-parts-placer
- rjwalters **kicad-tools**（物理/进化布局优化）：https://github.com/rjwalters/kicad-tools
- 按**数据流的块放置**（宏放中心、随信号流）——VLSI schematic-driven placement（USPTO 8028266）。
- 本实现取其"**功能分区 + 信号流方向 + 成组网格**"思想，落成**确定性**规划器（零随机、可复现、零 token）。
