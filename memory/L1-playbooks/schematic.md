# L1 Playbook · schematic（原理图放置/版面/连通性）

> domain: schematic

## ✅ 放置必须边界驱动，不是事后清理
页面开始先算 `page_rect`/`usable_rect`/`keepout_rects`（边框、右下角标题/明细表、图纸元数据、右侧标题列）。每放/移一个元件或组前，把整体可视对象（符号体、引脚、引脚名、位号/value、网标、附近注释、预期 wire stub）与可用区/keepout 比对。confidence 0.9
tags: placement, boundary

## ✅ 库符号当整体对象，不动子引脚
保持库符号为一个整体；不要单独移引脚/引脚名/轮廓来"挤进"版面。放不下就移整组、换大图纸、分页或选更紧凑符号。confidence 0.9
tags: symbol, integrity

## ❌ 禁止用 sch_PrimitivePin.modify 改库符号引脚
用它缩短/重定位库 MCU 引脚名会让引脚图形脱离符号体、破坏既有连通性（xl9555 上缩短 CH32V003 引脚名导致连接被毁）。被这样改过的符号视为损坏：从 checkpoint 恢复或删后重新整件放置再重连。可读性靠移整件/换符号/分页/加独立文字注释。confidence 0.95
tags: pins, forbidden, connectivity

## ✅ 右下角标题/明细表是硬 keepout
元件/引脚名/网标/线/注释不得压标题块或明细表。拥挤的 A4 移不开就换大/自定义图纸，存盘回读再继续；不要隐藏标题块或把符号/文字布线穿过它。GUI 显示明细表向上延伸时，把整列当右侧 keepout 列。confidence 0.9
tags: keepout, title-block

## ✅ MCU 长复用引脚名预留横向空白
库 MCU 符号显示长复用引脚名会让符号看起来远宽于本体。靠慷慨分块间距 + 远离标题块 + GUI 截图确认来解决；不要靠改 `pinName`（除非回读证明改了）。confidence 0.85
tags: mcu, readability

## ✅ NC 用一引脚 NC_* 网桩兜底
`ISCH_PrimitiveComponentPin.setState_NoConnected` 经 HTTP api_invoke 可能被拒；`sch_PrimitivePin.modify(...,{"noConnected":true})` 不可靠且会扰动引脚坐标。在验证到稳定 NC 原语前，用显式一引脚 `NC_*` 网桩并确认不与相邻网合并。confidence 0.75
tags: nc, fallback

## ✅ 每个电气连接用真实线/网标，非视觉相邻
不要靠视觉接近或非网标文字。长距离连接用命名网标，近脚用短线。confidence 0.9
tags: connectivity, netlabel

## ✅ 测试线后清理
BBox 边缘不是所有连接器符号可靠的引脚锚点。任何测试线后用 `schematic_read`/`getAll` 回读，存盘前清掉未连接/探针线。confidence 0.8
tags: probe, cleanup
