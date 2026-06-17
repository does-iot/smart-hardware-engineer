# L1 Playbook · jlceda-control（扩展 API 形状）

> 从旧 skill 实战蒸馏的 API 调用形状。每条标 valence(✅有效/❌无效有害) 与置信。
> domain: jlceda-control

## ✅ 找不到 API 用法：先查 references/20，再运行时自查，别凭记忆硬写
`references/20-jlceda-api-reference.md` 已内化官方全类方法签名(LIB/SCH/PCB/DMT/SYS ~28类) + 任务速查。
API 多为 BETA 会变 → 运行时自查为准：`cdp_eval.py --api <Class>` 列方法、`--expr "eda.<Class>.<m>.length"` 看形参数；
或 `jlceda_eval`(she-jlceda，需 SHE_ALLOW_EVAL=1) 跑 `Object.keys(eda)`；官方方法页 `pro-api.<class>.<method>.html` 有完整 TS 签名。confidence 0.9
tags: api-reference, discovery, cdp_eval, jlceda_eval

## ❌ 别用 computer-use 点 JLCEDA 菜单/项目树；用 jlceda_dmt_open / jlceda_menu（API）
JLCEDA 是 Electron 套壳，菜单/项目树是 Web 渲染(带动画、相对窗口定位)，加上 computer-use 在本机有 HiDPI 坐标错位
(实测窗口顶部的点被判成屏幕底部"程序坞")→ 像素点又慢又不稳、卡半天。根治：开/切文档用 `jlceda_dmt_open {type,name|index|uuid}`(列文档→容错匹配UUID→openDocument→回读sys.context)，
常见菜单用 `jlceda_menu {command}`(newSchematic/newPcb/zoomToAll/save/erc/drc/importChanges/listPcbs/startRatline…)。
唯一可能仍需 GUI 的是 importChanges 的"应用修改"模态 → 只按一次 `Return`，不要像素点。见 references/23。confidence 0.9
tags: menu, open-document, electron-shell, hidpi, no-pixel-click, dmt_open

## ✅ 排障先读日志 jlceda_logs（看 eda 那边在干什么）
通道/卡顿排障：`jlceda_status` 看连没连上 → `jlceda_logs {level:'warn'}` 看告警/超时/重拨 → `jlceda_logs {contains:'op名'}`
看某 op 在 eda 侧有没有 `op▶`后跟 `op✓/op✗`、耗时 ms。日志三源汇一处：source=eda(扩展经 __log__ 上报：op收发/连上/重拨)、source=mcp(she-mcp:连入/断开/超时/心跳/监听失败)。
文件 `~/.codex/smart-hardware-engineer/she-gateway.log` + 内存环；jlceda_logs 纯本地不阻塞。confidence 0.9
tags: logs, observability, jlceda_logs, troubleshooting

## ✅ 高层封装优先：能一条复合工具搞定的别拆成几十条原语（省 token）
原理图布局/板框/铺铜/缝合/选型/导出这类**机械重复**活，用 she-mcp 的高层复合工具，模型只给核心参数，本地算坐标：
`jlceda_sch_autoPlace`(分区+分页+避图框，给 components+sheet)、`jlceda_pcb_boardOutline`(rect/rounded/circle/obround/box86/poly+机械孔)、
`jlceda_pcb_arrange`(网格摆已有器件)、`jlceda_pcb_viaStitch`(GND 过孔阵列)、`jlceda_pcb_copperPour`(板框内缩铺铜)、
`jlceda_lib_resolveBom`(批量 LCSC→缓存，N 次在线搜并 1 次)、`jlceda_mfg_exportAll`(一键 Gerber/CPL/BOM/网表)、`jlceda_pcb_applyRules`(批量网类/差分)。
它们返回**紧凑摘要**不回吐坐标。见 references/22。confidence 0.9
tags: high-level, token-saving, auto-layout, board-outline, encapsulation

## ✅ 原理图避图框：autoPlace 按功能分区+网格+keepout，必要时传 pageRect 校准
JLCEDA 默认有图框/标题块；部件易与之重叠或越界。`jlceda_sch_autoPlace` 把可用区按信号流分区(电源左→主控中→模拟/RF 中右→接口右→无源底带)互不重叠铺满，网格摆放天然不重叠，标题块作 keepout 自动避开，溢出自动分页。
真实图纸坐标单位/原点/图框尺寸**首次接入要校准**：先 `getCurrentSchematicPageInfo` 回读边界当 `pageRect` 传入覆盖预设，标题块用 `keepouts` 覆盖；规划逻辑不变。confidence 0.85
tags: schematic, auto-layout, frame, keepout, pagination, calibrate

## ✅ 板框任意形状用 pcb.createOutline；铺铜 pcb.copperArea（API 待校准）
矩形板框走原生 `pcb.setOutlineRect`；圆/圆角/胶囊/86盒/多边形等用新原语 `pcb.createOutline`(she-mcp 已折线近似顶点；createPolygon 失败自动回退逐边线段闭合)。
铺铜 `pcb.copperArea` 依次试 `pcb_PrimitiveRegion/Fill/CopperArea/SolidRegion.create`，全失败会抛清晰错误——首次接入用 `jlceda_eval` 探 `Object.keys(eda).filter(k=>/Region|Fill|Copper/i.test(k))` 回填 handler。confidence 0.8
tags: board-outline, createOutline, copper-pour, copperArea, verify-live

## ✅ 找不到具名 op 就用通用 `jlceda_invoke`（覆盖全部 eda.* API）
she-jlceda 暴露 64 个 op（含 create/delete/modify/get/select/autoLayout/autoRouting/importSes/getDsn/setLayers/createNetClass/createDifferentialPair/openDocument/createSchematic/createPcb/zoomToAll/toast… 见 protocol.ts OPS）。
任何具名 op 没覆盖的方法 → 用 **`jlceda_invoke {path:"类.方法", args:[...], readback?:{path,args}}`** 直接调 `eda.类.方法(...args)`，签名查 references/20。删除类：`sch.deleteComponents`/`pcb.deleteLines`/… 或 invoke `*.delete(primitiveIds)`。confidence 0.9
tags: invoke, full-coverage, delete, all-api

## ✅ 核心调用形态记牢（取自官方文档）
选型 `eda.lib_Device.search(key)` → 放置 `eda.sch_PrimitiveComponent.create(完整搜索项, x, y, subPartName?, rotation?, mirror?, addIntoBom?, addIntoPcb?)`；
连线 `eda.sch_PrimitiveWire.create(line, net, ...)`；网络标识 `createNetFlag(identification, net, x, y, ...)`；
导PCB `eda.pcb_Document.importChanges(uuid?)` → 回读 `eda.pcb_Net.getNetlist()`；
板框 `eda.pcb_MathPolygon.createPolygon(['R',0,h,w,h,0,0])` → `eda.pcb_PrimitivePolyline.create(net, layer, poly, lineWidth)`；
布线 `eda.pcb_PrimitiveLine.create(net, layer, sx, sy, ex, ey, lineWidth)`；
导出 `eda.pcb_ManufactureData.getGerberFile(fileName)`/`getPickAndPlaceFile(fileName,'csv')`/`getNetlistFile(fileName)`；
上下文 `eda.dmt_Project.getCurrentProjectInfo()` + `eda.dmt_Schematic.getCurrentSchematicPageInfo()` + `eda.dmt_Pcb.getCurrentPcbInfo()`。confidence 0.85
tags: api-shapes, core-calls

## ✅ lib_Device.search 只传关键词最稳
`eda.lib_Device.search(keyword)` 用单关键词可靠工作；给可选参数传 `None`/空占位会返回 `[object Object]` 错误。confidence 0.9
tags: library, search

## ✅ sch_PrimitiveComponent.create 传完整库搜索项并回读修补
尽量传完整库搜索项；最小化 `{uuid, libraryUuid}` 创建会丢/改供应商/BOM 属性。放置后回读修补 `supplierId`/`otherProperty`/`addIntoBom`/`addIntoPcb`。confidence 0.85
tags: schematic, bom, place

## ❌ sch_Document.autoRouting 返回 {} 不代表连上
可能返回 `{}` 却没有真正连线新元件；必须 `schematic_read` 或活动页 `getAll` 回读确认。confidence 0.85
tags: schematic, autoroute, readback

## ✅ dmt_EditorControl.openDocument(uuid) 是稳定切页法
已知文档 UUID 时，`eda.dmt_EditorControl.openDocument(documentUuid)` 比反复点项目树稳。切后用文档特定计数（原理图元件/线数 或 PCB 元件/焊盘/板框数）间接确认活动文档。confidence 0.9
tags: document, switch, readback

## ✅ 活动页放置校验优先用 getAll 而非可能过期的 schematic_read
切页后 `eda_context` 可能已报新页，但 `schematic_read` 仍返回旧页快照。写前用 `eda.sch_PrimitiveComponent.getAll`/`eda.sch_PrimitiveWire.getAll` 交叉确认。confidence 0.8
tags: schematic, readback, stale

## ✅ 大元件集分批读
先 `eda.pcb_PrimitiveComponent.getAllPrimitiveId()`，再分批 `eda.pcb_PrimitiveComponent.get([...])`（按位号/功能分组）。避免一次性 `getAll()` 截断。confidence 0.85
tags: pcb, read, batch

## ❌ pcb_PrimitivePad.getAll 不要填 null 占位
`getAll(null,"SW01",null,null)` 可能返回 `[]`；用最短有效调用 `getAll()` 或 `getAll(1)` 再本地过滤。confidence 0.8
tags: pcb, pad, read

## ✅ 名称不可信，回读确认引脚数
不要相信 `SH1.0X3` 之类名称就是 3 脚；放置后 `schematic_read`/`getAll` 确认实际引脚数（曾出现搜索的 3 脚连接器产生 5 脚符号）。confidence 0.8
tags: library, pins, readback

## ❌ global `eda` 未定义 / 只暴露 legacy SCH 对象时，别做高风险直接写
经 CDP 看到页面 title 对、但 `eda` 全局未定义、只暴露旧版 SCH 对象时，说明扩展 API 表面还没就绪。
此时不要尝试高风险直接写（会写空/写错上下文）。先确认 `eda` 可用 + `eda_context` 一致，再写；
否则只做只读/本地 Gate-1/排队工作。来源：voice_touch_switch_86 实战(L0-20260616-ci1303)。confidence 0.85
tags: eda-global, legacy-sch, cdp, write-safety

## ✅ 写前用 eda_context 核对上下文
GUI 跳到别的工程/起始页时，API 写会静默写到错上下文。每次写前 `eda_context` 确认 `currentProjectInfo.friendlyName` 与目标一致。confidence 0.9
tags: context, safety
