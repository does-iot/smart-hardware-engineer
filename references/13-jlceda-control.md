# 13 · JLCEDA 控制（代码优先 + 扩展 API 精修）

如何把 Design IR 稳定地落到嘉立创EDA 专业版。**不要逐元件裸操控 GUI。**

## 1. 控制通道（优先级从上到下）

| # | 通道 | 用途 | 何时用 |
|---|------|------|--------|
| 1 | **she-jlceda**（`../she-mcp/` ↔ `../jlceda-extension/` 网关）—— **唯一写通道** | 经 `jlceda_*` 工具调 `eda.*`（多路复用/超时/分道/回读/离线选型） | 默认。见 `21-self-built-mcp.md` |
| 2 | **CDP 9222**（`../scripts/cdp_eval.py`） | **只读**诊断（主世界无 `eda`，不能写）、激活可编辑页、读 DRC 面板 | 诊断/页面激活 |
| 3 | **Computer Use** | 点"应用修改"模态、启动 JLCEDA 等 GUI 兜底 | 必须 GUI 时 |

> 老的 `jlceda-mcp`(8765) / `easyeda-copilot`(8787) 已于 2026-06-16 替换为 she-jlceda 并删除（队头阻塞、Codex 托管不可控）。本文档其余章节描述的是 `eda.*` 扩展 API 用法，与通道无关——she-jlceda 的网关在 `eda` 上下文里调的就是这些 API。

## 2. 关键 API 地图（按设计阶段）

> 调用形态以 `eda.<Class>.<method>` 为准（具体签名查 https://prodocs.lceda.cn/cn/api/reference/pro-api.html ）。以下标注的"形状教训"来自旧 skill 实战，已迁入 `memory/L1-playbooks/jlceda-control.md`。

### 库 / 选型
- `eda.lib_Device.search(keyword)` —— **只传关键词最稳**；传 `None`/空占位会返回 `[object Object]` 错误。
- `LIB_Symbol` / `LIB_Footprint` / `LIB_Device` / `LIB_3DModel` —— 符号/封装/器件/3D。

### 文档树 / 切页
- `eda.dmt_EditorControl.openDocument(documentUuid)` —— **已知 UUID 时切页最稳**；切后用文档特定计数（原理图元件/线数，或 PCB 元件/焊盘/板框数）间接确认活动文档。
- `DMT_Schematic.getCurrentSchematicPageInfo()` / `DMT_Pcb.getCurrentPcbInfo()` —— 判断当前是否可编辑页（桥连接的前提）。

### 原理图
- `eda.sch_PrimitiveComponent.create(...)` —— **尽量传完整库搜索项**；最小化 `{uuid, libraryUuid}` 会丢/改供应商/BOM 属性，需回读修补 `supplierId`/`otherProperty`/`addIntoBom`/`addIntoPcb`。
- `eda.sch_PrimitiveWire` / 网标 —— 每个电气连接用真实线或显式网标。
- `eda.sch_PrimitiveComponent.getAll()` / `eda.sch_PrimitiveWire.getAll()` —— 活动页放置校验（比可能过期的 `schematic_read` 可靠）。
- `eda.sch_Document.autoRouting(...)` —— **可能返回 `{}` 却没连上**；必须回读确认。
- **禁止** 用 `eda.sch_PrimitivePin.modify` 改库符号引脚来"挤版面/改 NC"——会让引脚图形脱离符号、破坏连通性；NC 用一引脚 `NC_*` 网桩作为有据兜底。
- `SCH_Drc` —— ERC。

### 原理图 → PCB
- `eda.pcb_Document.importChanges(...)` —— **可能返回 `true` 但仍有"确认导入信息"模态在等**；用 Computer Use 点"应用修改"，等"导入完成"toast，再核对元件/焊盘/网表计数。
- 导入后必查 `eda.pcb_Net.getNetlist()` 的 `pinInfoMap` 是否填充；个别 IC（如 CH32V003/U1）可能 net 为空，可用 `eda.pcb_PrimitivePad.modify(primitiveId, {"net": ...})` 修补，并记为同步风险、重跑一致性检查。

### PCB / 布局 / 布线
- 大元件集：先 `eda.pcb_PrimitiveComponent.getAllPrimitiveId()` 再分批 `get([...])`，按位号/功能分组，避免一次性 `getAll()` 截断。
- `eda.pcb_PrimitivePad.getAll()` —— 可选参数**不要填 `null` 占位**（`getAll(null,"SW01",null,null)` 可能返回 `[]`）；用最短有效调用再本地过滤。
- 板框：优先 `eda.pcb_MathPolygon.createPolygon(['R',0,boardHeight,boardWidth,boardHeight,0,0])` 生成原生 `pcb_PrimitivePolyline`，而不是四条 layer-11 线（后者可能被自动布线器拒绝/误解）。矩形形式导出的自动布线 Y 范围是 `[sourceY-height, sourceY]`，元件用正 0..height 坐标时 `sourceY` 通常应等于 `boardHeight`。
- `eda.pcb_PrimitiveLine.create(...)` —— 创建真实可识别铜；可做"测试线"探针验证连通，但**不是布线策略**（长斜线会造成大量间距违规）；记录每条 id，失败用 `eda.pcb_PrimitiveLine.delete([...])` 删。
- 机械孔：用非金属化焊盘原语而非带网过孔：`eda.pcb_PrimitivePad.create(12,"MH1",x,y,0,["ELLIPSE",d,d],"",["ROUND",d],0,0,0,false,"NORMAL",null,null,null,true)`；回读 `metallization:false`、`net:""`，M3 用 3.2mm。
- `PCB_Drc` —— `eda.pcb_Drc.check(...,true,true)` 返回嵌套 `[MaxDepthExceeded]` 时，用 Computer Use 读 GUI DRC 面板（点"间距错误"看 对象1/对象2/层/距离）。
- 自动布线后**不信完成 toast**：保存 → 统计 `pcb_PrimitiveLine`/`pcb_PrimitiveVia` → 重跑 `pcb_Drc.check`。

### 制造导出
- **最短调用最稳**：`getGerberFile(prefix)`、`getPickAndPlaceFile(prefix,'csv')`、`getNetlistFile(prefix)` 已验证可导出；加单位/格式/options 的长调用可能返回空。失败写进 manifest，不阻塞整包。
- 打包工程目录用 Python `zipfile`（UTF-8 安全），命令行 `zip` 在 macOS 会损坏中文名；关键 README/清单可加 ASCII 别名。

## 3. 桥接前置（preflight）

桥只在"可编辑的原理图/PCB 页"连接。脚本沿用并保留在 `../scripts/`：

```bash
python3 ../scripts/check_jlceda_bridge.py            # 被动检查
python3 ../scripts/jlceda_preflight.py --dry-run     # 预演
# 获授权写时，干净启动 + CDP 激活可编辑页：
python3 ../scripts/jlceda_preflight.py --execute \
  --project /path/to/project.eprj2 \
  --activate-document --tree-document-text <可见的原理图或PCB名> --wait-bridge 30
```

要点（来自实战）：
- **干净启动**：先 `pgrep -x LCEDA-Pro`、`pkill`，再 `open -n`；进程匹配只认 app，别误杀 `JLCEDA-MCP` 运行时。
- **CDP 激活最可靠**：`--remote-debugging-port` + 定位项目树文本 + `Input.dispatchMouseEvent`；固定坐标和合成 DOM MouseEvent 都可能失败。
- **anti-throttling**：默认带 `--disable-background-timer-throttling`/`--disable-backgrounding-occluded-windows`/`--disable-renderer-backgrounding`，否则截图/切焦点会冻结 renderer → WebSocket 1001 断桥。
- **状态文件会过期**：写前 `lsof -nP -iTCP:8765 -sTCP:LISTEN` 确认端口在听 + 一次 `eda_context` 成功，别只看 status JSON。
- **frontmost**：坐标点击前 `osascript -e 'tell application "System Events" to set frontmost of process "LCEDA-Pro" to true'`，必要时 `screencapture` 确认前台真是 JLCEDA。

## 4. 多线程协调（单写者）

多 Codex 线程共享一个 JLCEDA GUI。写前读协调锁 `/Users/apple/Documents/pcb/JLCEDA_COORDINATION.md`：
- 确认无他人是当前 writer；本线程已声明 writer；`bridgeClientCount==1`；`eda_context` 的工程/文档对得上目标。
- 等待 writer 期间只做只读检查、本地规划、BOM/文档、不碰活动工程的脚本。
- 别在他人可能在用时重启/杀 JLCEDA。

## 5. 驱动（IR → 操作）落地建议

`../scripts/` 里给出 `ir_to_jlceda` 的约定（见 `ir/README.md`）。驱动应：
1. 读 IR → 读 JLCEDA 现状 → 计算差异（要创建/要修补/已一致）。
2. 分阶段、小批量执行，每批回读校验，写 op-log。
3. 失败给出根因四分类（见 `01`），交 replan。
4. 全程幂等：稳定标识 + 存在则核对，重跑不重复。
