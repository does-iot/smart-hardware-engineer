# L1 Playbook · pcb（导入/布局/布线/DRC/丝印）

> domain: pcb, placement, routing

## ❌ importChanges 返回 true ≠ 导入完成
`eda.pcb_Document.importChanges(...)` 可能返回 `true` 而 GUI 还有"确认导入信息"模态在等。用 Computer Use 点"应用修改"，等"导入完成"toast，再核对元件/焊盘/网表计数。confidence 0.9
tags: import, modal

## ✅ 导入后查 IC 焊盘 net 是否填充，必要时修补
导入后查 `eda.pcb_Net.getNetlist()` 的 `pinInfoMap`；曾出现全部元件导入但 CH32V003/U1 焊盘 `net:""`。原理图回读已确认正确映射时，可用 `eda.pcb_PrimitivePad.modify(primitiveId,{"net":...})` 修补，并记为同步风险、重跑一致性检查。confidence 0.85
tags: netlist, pad, repair

## ✅ 板框用原生 polyline，不用四条线
`eda.pcb_MathPolygon.createPolygon(['R',0,boardHeight,boardWidth,boardHeight,0,0])` 生成原生 `pcb_PrimitivePolyline`。四条 layer-11 线组成的"闭合"框可能被自动布线器拒绝/误解。矩形形式自动布线 Y 范围 `[sourceY-height, sourceY]`，元件用正 0..height 坐标时 `sourceY` 通常等于 `boardHeight`。confidence 0.85
tags: outline, autoroute

## ✅ 机械孔用非金属化焊盘原语
`eda.pcb_PrimitivePad.create(12,"MH1",x,y,0,["ELLIPSE",d,d],"",["ROUND",d],0,0,0,false,"NORMAL",null,null,null,true)`，回读 `hole`/`metallization:false`/`net:""`，再 DRC。M3 用 3.2mm（除非机械图另有规定）。confidence 0.85
tags: mounting-hole

## ✅ pcb_PrimitiveLine.create 只作测试探针，不作布线策略
它创建真实可识别铜（一条 `BUCK_FB` 测试线让连接错误减一）。但长直/斜线穿密集区会造大量间距违规。记录每条 id，失败用 `eda.pcb_PrimitiveLine.delete([...])` 删。confidence 0.8
tags: route, probe

## ✅ 自动布线后不信完成 toast
保存 → 统计 `pcb_PrimitiveLine`/`pcb_PrimitiveVia` → 重跑 `pcb_Drc.check`，确认连接错误清零。confidence 0.9
tags: autoroute, verify

## ✅ autoroute 没连先怀疑原理/网表/布局
不要先怪布线器或绕路手布。把原理图/网表/布局正确性当第一嫌疑。confidence 0.9
tags: rootcause

## ✅ 布线前清 placement DRC
密集去耦/无源件看着 OK 也可能报 pad-to-pad 间距 0mil。用 DRC 对象对先移件再布线；不要带重叠进布线。confidence 0.9
tags: placement, drc

## ✅ DRC 返回 MaxDepthExceeded 时读 GUI 面板
`eda.pcb_Drc.check(...,true,true)` 返回嵌套 `[MaxDepthExceeded]` 时，用 Computer Use 读 GUI DRC 面板，点"间距错误"看 对象1/对象2/层/距离列，比截断的 API 输出有用。confidence 0.85
tags: drc, gui

## ✅ 丝印是独立制造门
布局/布线后做专门丝印复检：位号/value/连接器名不压焊盘/过孔/板边/元件体/Pin1/极性，密集 0603 区尤其。Gerber 预览确认可读。confidence 0.85
tags: silk

## ✅ 换器件/封装后 PCB 封装可能没替换
改原理图器件/封装元数据不一定替换已导入的 PCB 封装。若 `importChanges` 留旧封装：手动放新 PCB 库器件、设位号、`pcb_PrimitivePad.modify` 迁移焊盘网、删旧件、保/修本地走线、确认无旧供应商/名残留、重跑 DRC。confidence 0.8
tags: footprint, replace
