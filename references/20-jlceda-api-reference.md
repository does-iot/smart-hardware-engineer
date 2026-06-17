# 20 · JLCEDA 扩展 API 速查（权威·内化自官方文档）

解决"找不到 JLCEDA 操作 API 用法"。本文方法签名取自官方文档
https://prodocs.lceda.cn/cn/api/reference/pro-api.html （2026-06 通读内化）。
**找不到某 API 时**：先按 §1 运行时自查，再查本表，最后查官方页。

## 1. 运行时自查（最可靠，永远先用这个）

API 随版本演进，**别凭记忆硬写**。三种当场确认签名的方法：

1. **jlceda-mcp 的 `api_search`**：搜方法名/关键词，返回签名（首选）。
2. **CDP 直查**（`scripts/cdp_eval.py`，不依赖 8765/8787）：
   ```bash
   python3 scripts/cdp_eval.py --expr "Object.keys(eda).filter(k=>/PrimitiveComponent|Device|Net|Drc/.test(k))"
   python3 scripts/cdp_eval.py --expr "Object.getOwnPropertyNames(Object.getPrototypeOf(eda.sch_PrimitiveComponent))"
   python3 scripts/cdp_eval.py --expr "eda.sch_PrimitiveComponent.create.length"   # 形参个数
   ```
3. **官方文档 URL 规律**：类页 `…/pro-api.<classlower>.html`，方法详情页
   `…/pro-api.<classlower>.<methodlower>.html`（含完整 TS 签名 + 参数类型 + 返回值）。
   例：`pro-api.pcb_mathpolygon.createpolygon.html`。

> 调用形态：`eda.<Class>.<method>(...)`（如 `eda.sch_PrimitiveComponent.create(...)`）。
> 经 jlceda-mcp 用 `api_invoke`；经自建扩展/CDP 直接 `await eda.<...>`。多数方法标 **(BETA)**，签名可能变——以运行时自查为准。

## 2. 任务导向速查（最常用流程的精确调用）

### 选型 → 放置原理图器件
```js
// 1) 搜库（只传 key 最稳；其余可选参数别填 null）
const items = await eda.lib_Device.search(keyword);   // → ILIB_DeviceSearchItem[]
// 2) 放置：component 传【完整搜索项】，不要只传 {uuid}（否则丢 BOM/供应商属性）
const pid = await eda.sch_PrimitiveComponent.create(items[0], x, y /*, subPartName, rotation, mirror, addIntoBom, addIntoPcb */);
// 3) 回读校验 + 修补 addIntoBom/addIntoPcb/supplierId
const all = await eda.sch_PrimitiveComponent.getAll();
```
按 LCSC 编号取件：`eda.lib_Device.getByLcscIds(lcscIds, libraryUuid?, allowMultiMatch?)`。

### 画连线 / 网络标识 / 端口
```js
await eda.sch_PrimitiveWire.create(line, net /*, color, lineWidth, lineType */); // line=折线点；net=网名字符串
await eda.sch_PrimitiveComponent.createNetFlag(identification, net, x, y, rotation?, mirror?); // GND/Power 等网络标识
await eda.sch_PrimitiveComponent.createNetPort(direction, net, x, y, rotation?, mirror?);      // 网络端口(IN/OUT/BI)
// 地/电源标识器件 UUID：setNetFlagComponentUuid_Ground/_Power/_AnalogGround/_ProtectGround(component)
```

### 原理图检查 / 保存
```js
await eda.sch_Drc.check(strict?, userInterface?, includeVerboseError?);  // ERC
await eda.sch_Document.save();
```

### 原理图 → PCB 导入（关键：回读 netlist）
```js
await eda.pcb_Document.importChanges(uuid?);            // 从原理图导入变更（GUI 可能弹"应用修改"模态，需点）
const netlist = await eda.pcb_Net.getNetlist(type?);   // 回读确认 pinInfoMap 已填充
// 空 net 焊盘修补：eda.pcb_PrimitivePad.modify(primitiveId, {net: "..."})
await eda.pcb_Document.startCalculatingRatline();      // 需要飞线时
```

### 板框（原生 polyline，别用四条线）
```js
const poly = eda.pcb_MathPolygon.createPolygon(['R', 0, h, w, h, 0, 0]); // → IPCB_Polygon|undefined(数据非法时)
await eda.pcb_PrimitivePolyline.create(net, layer, poly, lineWidth, primitiveLock?); // 板框放 layer=BoardOutline
```
`createPolygon(polygon: TPCB_PolygonSourceArray)`：数组首元素是段类型（`'R'`矩形等），后随坐标。

### 布局 / 摆件
```js
await eda.pcb_PrimitiveComponent.create(component, layer, x, y, rotation?, primitiveLock?);
const ids = await eda.pcb_PrimitiveComponent.getAllPrimitiveId(layer?, primitiveLock?); // 大集合先取ID
const objs = await eda.pcb_PrimitiveComponent.get(ids.slice(0, N));                     // 再分批 get
await eda.pcb_PrimitiveComponent.modify(primitiveId, {/* x,y,rotation,layer... */});
```

### 布线 / 过孔 / 机械孔
```js
await eda.pcb_PrimitiveLine.create(net, layer, startX, startY, endX, endY, lineWidth, primitiveLock?); // 真实铜
await eda.pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, viaType, blindViaName?, solderMaskExpansion?, primitiveLock?);
// 机械孔=非金属化焊盘：eda.pcb_PrimitivePad.create(layer, padNumber, x, y, rotation, pad, net, hole, ... , metallization=false, ...)
```

### PCB 规则 / 网类 / 差分
```js
await eda.pcb_Drc.createNetClass(netClassName, nets, color?);
await eda.pcb_Drc.createDifferentialPair(name, positiveNet, negativeNet);
await eda.pcb_Drc.check(strict?, userInterface?, includeVerboseError?); // 返回 MaxDepthExceeded 时读 GUI DRC 面板
await eda.pcb_Layer.setTheNumberOfCopperLayers(numberOfLayers);          // 2/4 层
```

### 自动布线（含 FreeRouting 往返）
```js
await eda.sch_Document.autoRouting(props);                 // 原理图自动连线(BETA)；返回{}也要回读
await eda.pcb_Document.importAutoRouteSesFile(sesFile);    // 导入 SES（FreeRouting 结果）
const dsn = await eda.pcb_ManufactureData.getDsnFile(fileName); // 导出 DSN 给 FreeRouting
// 自动布线后：save → 统计 pcb_PrimitiveLine/Via → 重跑 pcb_Drc.check
```

### 制造导出（最短调用最稳）
```js
await eda.pcb_ManufactureData.getGerberFile(fileName /*, colorSilkscreen, unit, digitalFormat, other, layers, objects */);
await eda.pcb_ManufactureData.getPickAndPlaceFile(fileName, 'csv' /*, unit */);
await eda.pcb_ManufactureData.getNetlistFile(fileName /*, netlistType */);
await eda.pcb_ManufactureData.getBomFile(fileName, fileType, template, ...);
// 下单边界：placePcbOrder/placeSmtComponentsOrder(interactive, ignoreWarning) —— 仅在用户确认后
```

### 文档树 / 上下文（= MCP 的 eda_context）
```js
eda.dmt_Project.getCurrentProjectInfo();          // 工程
eda.dmt_Schematic.getCurrentSchematicPageInfo();  // 当前原理图页（桥可编辑页判断也用它）
eda.dmt_Pcb.getCurrentPcbInfo();                  // 当前 PCB
eda.dmt_EditorControl.openDocument(documentUuid, splitScreenId?); // 已知UUID切文档最稳
eda.dmt_EditorControl.activateDocument(tabId);
```

## 3. 全类方法索引（参数名取自官方表）

### 综合库 LIB_*
**LIB_Device**: `search(key, libraryUuid?, classification?, symbolType?, itemsOfPage?, page?)` · `getByLcscIds(lcscIds, libraryUuid?, allowMultiMatch?)` · `get(deviceUuid, libraryUuid)` · `create/modify/copy/delete(...)`
**LIB_Symbol** / **LIB_Footprint**: `search(key, libraryUuid?, classification?[, symbolType], itemsOfPage?, page?)` · `get(uuid, libraryUuid)` · `getRenderImage(source)` · `openInEditor(uuid, libraryUuid, splitScreenId?)` · `create/modify/copy/delete/updateDocumentSource(...)`

### 原理图 SCH_*
**SCH_Document**: `autoLayout(props)` · `autoRouting(props)` · `importChanges()` · `save()`
**SCH_PrimitiveComponent**: `create(component, x, y, subPartName?, rotation?, mirror?, addIntoBom?, addIntoPcb?)` · `createNetFlag(identification, net, x, y, rotation?, mirror?)` · `createNetPort(direction, net, x, y, rotation?, mirror?)` · `createShortCircuitFlag(x, y, rotation?, mirror?)` · `getAll(componentType?, allSchematicPages?)` · `getAllPrimitiveId(componentType?, allSchematicPages?)` · `get(primitiveIds)` · `getAllPinsByPrimitiveId(primitiveId)` · `getAllPropertyNames()` · `modify(primitiveId, property)` · `delete(primitiveIds)` · `placeComponentWithMouse(component, subPartName?)` · `setNetFlagComponentUuid_Ground/_Power/_AnalogGround/_ProtectGround(component)` · `setNetPortComponentUuid_IN/_OUT/_BI(component)`
**SCH_PrimitiveWire**: `create(line, net, color?, lineWidth?, lineType?)` · `getAll(net?)` · `getAllPrimitiveId(net?)` · `get/modify/delete(...)`
**SCH_PrimitivePin**（仅符号编辑器）: `create(x, y, pinNumber, pinName, rotation?, pinLength?, pinColor?, pinShape?, pinType?)` · `getAll()` · `get/modify/delete(...)`
**SCH_PrimitiveText**: `create(x, y, content, rotation?, textColor?, fontName?, fontSize?, bold?, italic?, underLine?, alignMode?)` · `getAll()` · `get/modify/delete(...)`
**SCH_Drc**: `check(strict?, userInterface?, includeVerboseError?)`
**SCH_ManufactureData**: `getBomFile(fileName, fileType, template, filterOptions?, statistics?, property?, columns?, assemblyVariantsConfig?)` · `getNetlistFile(fileName, netlistType?)` · `getExportDocumentFile(...)` · `placeComponentsOrder(interactive, ignoreWarning)`
**SCH_SelectControl**: `getSelectedPrimitives()` · `getSelectedPrimitives_PrimitiveId()` · `getAllSelectedPrimitives()` · `doSelectPrimitives(primitiveIds)` · `doCrossProbeSelect(components, pins, nets, highlight, select)` · `clearSelected()` · `getCurrentMousePosition()`

### PCB PCB_*
**PCB_Document**: `importChanges(uuid?)` · `save(uuid?)` · `startCalculatingRatline()` · `stopCalculatingRatline()` · `getCalculatingRatlineStatus()` · `getPrimitiveAtPoint(x, y)` · `getPrimitivesInRegion(left, right, top, bottom, leftToRight?)` · `importAutoLayoutJsonFile(file)` · `importAutoRouteJsonFile(file)` · `importAutoRouteSesFile(file)` · `navigateToCoordinates(x, y)` · `zoomToBoardOutline()` · `convertCanvasOriginToDataOrigin(x,y)` / `convertDataOriginToCanvasOrigin(x,y)`
**PCB_PrimitiveComponent**: `create(component, layer, x, y, rotation?, primitiveLock?)` · `getAll(layer?, primitiveLock?)` · `getAllPrimitiveId(layer?, primitiveLock?)` · `get(primitiveIds)` · `getAllPinsByPrimitiveId(primitiveId)` · `modify(primitiveId, property)` · `delete(primitiveIds)` · `placeComponentWithMouse(component)`
**PCB_PrimitivePad**: `create(layer, padNumber, x, y, rotation, pad, net, hole, holeOffsetX, holeOffsetY, holeRotation, metallization, padType, specialPad, solderMaskAndPasteMaskExpansion, heatWelding, primitiveLock)` · `getAll(layer?, net?, primitiveLock?, padType?)` · `getAllPrimitiveId(...)` · `get/modify/delete(...)`
**PCB_PrimitiveLine**: `create(net, layer, startX, startY, endX, endY, lineWidth, primitiveLock?)` · `getAll(net?, layer?, primitiveLock?)` · `getAllPrimitiveId(...)` · `get/modify/delete(...)`
**PCB_PrimitiveVia**: `create(net, x, y, holeDiameter, diameter, viaType, designRuleBlindViaName?, solderMaskExpansion?, primitiveLock?)` · `getAll(net?, primitiveLock?)` · `get/modify/delete(...)`
**PCB_PrimitivePolyline**: `create(net, layer, polygon, lineWidth, primitiveLock?)` · `getAll(net?, layer?, primitiveLock?)` · `get/modify/delete(...)`
**PCB_MathPolygon**: `createPolygon(polygon: TPCB_PolygonSourceArray) → IPCB_Polygon|undefined` · `createComplexPolygon(complexPolygon)` · `splitPolygon(complexPolygons)` · `convertImageToComplexPolygon(imageBlob, w, h, tolerance, simplification, smoothing, despeckling, whiteAsBackgroundColor, inversion)` · `calculateWidth/Height(complexPolygon)`
**PCB_Net**: `getNetlist(type?)` · `setNetlist(type, netlist)` · `getAllNets()` · `getAllNetsName()` · `getNet(net)` · `getAllPrimitivesByNet(net, primitiveTypes?)` · `getNetLength(net)` · `highlightNet/unhighlightNet/selectNet/unselectNet(net)` · `setNetColor(net, color)`
**PCB_Drc**: `check(strict?, userInterface?, includeVerboseError?)` · `createNetClass(name, nets, color?)` · `createDifferentialPair(name, posNet, negNet)` · `createEqualLengthNetGroup(name, nets, color?)` · `createPadPairGroup(name, padPairs)` · `getCurrentRuleConfiguration()` · `getRuleConfiguration(name)` · `saveRuleConfiguration(cfg, name, allowOverwrite?)` · `overwriteNetRules/overwriteRegionRules(...)` · (add/remove/modify/delete 对应组)
**PCB_ManufactureData**: `getGerberFile(fileName, colorSilkscreen?, unit?, digitalFormat?, other?, layers?, objects?)` · `getPickAndPlaceFile(fileName, fileType, unit?)` · `getNetlistFile(fileName, netlistType?)` · `getBomFile(fileName, fileType, template, ...)` · `getDsnFile(fileName)` · `get3DFile(...)` · `getPdfFile(...)` · `getDxfFile(fileName, layers, objects)` · `getManufactureData()` · `placePcbOrder/placeSmtComponentsOrder/placeComponentsOrder(interactive, ignoreWarning)`
**PCB_Layer**: `setTheNumberOfCopperLayers(n)` · `getAllLayers()` · `setLayerVisible(layer, setOtherLayerInvisible?)` · `setLayerInvisible(...)` · `selectLayer(layer)` · `lockLayer/unlockLayer(layer)` · `setPcbType(pcbType)` · `addCustomLayer()` · `modifyLayer(layer, property)`
**PCB_SelectControl**: 同 SCH_SelectControl 形态（getSelectedPrimitives / doSelectPrimitives / clearSelected / getCurrentMousePosition …）

### 文档树 DMT_*
**DMT_EditorControl**: `openDocument(documentUuid, splitScreenId?)` · `activateDocument(tabId)` · `closeDocument(tabId)` · `getCurrentRenderedAreaImage(tabId)` · `generateIndicatorMarkers(markers, color, lineWidth, zoom, tabId)` · `zoomToAllPrimitives(tabId?)` · `zoomToRegion(...)` · `createSplitScreen/activateSplitScreen(...)`
**DMT_Schematic**: `getCurrentSchematicPageInfo()` · `getCurrentSchematicInfo()` · `getAllSchematicPagesInfo()` · `getAllSchematicsInfo()` · `createSchematic(boardName)` · `createSchematicPage(schematicUuid)` · `modifySchematicPageName(uuid, name)` · `modifySchematicPageTitleBlock(showTitleBlock, titleBlockData)`
**DMT_Pcb**: `getCurrentPcbInfo()` · `getAllPcbsInfo()` · `getPcbInfo(uuid)` · `createPcb(boardName)` · `modifyPcbName(uuid, name)`
**DMT_Project**: `getCurrentProjectInfo()` · `getProjectInfo(uuid)` · `getAllProjectsUuid(teamUuid?, folderUuid?, workspaceUuid?)` · `openProject(uuid)` · `createProject(...)`

### 系统 SYS_*
**SYS_Environment**: `getEditorCurrentVersion()` · `isJLCEDAProEdition()` · `isEasyEDAProEdition()` · `getUserInfo()` · `isClient()/isWeb()/isOnlineMode()/isOfflineMode()`
其它常用：**SYS_WebSocket**（自建网关用）· **SYS_Storage**（扩展存储）· **SYS_Message**（toast）· **SYS_Dialog**（对话框）· **SYS_FileSystem/SYS_FileManager**（文件）。

## 4. 关键类型/约定（避免参数填错）

- `component`（sch/pcb create）= `lib_Device.search()` 返回的**完整 ILIB_DeviceSearchItem**，不是 `{uuid}`。
- `net` 多为**网名字符串**；`primitiveIds`/`primitiveId` 为图元 ID（先 `getAllPrimitiveId` 再用）。
- `layer` 用 `EPCB_LayerId` 枚举（顶/底/丝印/板框等）；铜层、丝印层取值查 `pro-api.epcb_layerid.html`。
- `TPCB_PolygonSourceArray`：段数组，首元素段类型（`'R'`=矩形…），后跟坐标；`createPolygon` 返回 `undefined` 表示数据非法。
- `pad`/`hole`/`specialPad` 用 `TPCB_PrimitivePadShape`/`TPCB_PrimitivePadHole` 等（查对应 type 页）。
- 多数方法 **(BETA)**：签名可能随版本变 → 始终以 §1 运行时自查为准。
- 坐标单位：用 `eda.sys_Unit` / 文档单位换算；canvas 与 data 坐标用 `pcb_Document.convert*Origin*` 互转。

## 5. 易错点（详见 memory/L1-playbooks/jlceda-control.md、pcb.md）

- `lib_Device.search` 只传 key 最稳；可选参数填 `null` 会报 `[object Object]`。
- `pcb_PrimitivePad.getAll` 可选参数别填 `null`（会返回 `[]`）；用最短调用再本地过滤。
- `importChanges` 返回 `true`≠完成（GUI 可能等"应用修改"模态）；`autoRouting` 返回 `{}`≠连上 → **回读**。
- 不靠返回值，靠回读：`getAll`/`getNetlist`/DRC/截图。
- 别用 `sch_PrimitivePin.modify` 改库符号引脚（破坏连通性）。
