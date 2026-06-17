# 21 · 自研可靠通道（she-mcp + 扩展网关）

替换不可靠的现成 MCP。这是针对反复出现的"通道不稳定/队头阻塞/超时"的**根治**方案。

## 1. 为什么现成 MCP 不靠谱（实测根因）

| 现象 | 根因 |
|------|------|
| 一个 `component_select`/在线库搜索卡住 → 整个 `jlceda-mcp` 后续调用全超时 | **单一串行队列的队头阻塞**：慢的在线调用堵死了快的本地读写 |
| 8765 hub `stopped` / 8787 端口冲突 / 重启 Codex 才好 | 都是 **Codex 托管的 stdio MCP**，子进程修不了 |
| CDP 主世界无 `eda`，不能写 | CDP 只读，不是写通道 |

## 2. 架构（两层，我们掌控）

```
Codex ──stdio──> she-mcp(我们的MCP, Node/TS) ──WebSocket──> jlceda-extension 网关(JLCEDA内, eda上下文) ──> eda.*
        工具调用                  监听 127.0.0.1:8766/she          扩展 dial 进来                直接调 API + 回读
```

- **she-mcp**（`she-mcp/`）：Codex 启动的 stdio MCP。**它监听** WebSocket（不是连出去）。
- **jlceda-extension 网关**（`jlceda-extension/`）：导入 JLCEDA、跑在 `eda` 上下文、**dial 进** she-mcp 的监听口。

> **关键事实**：官方 `SYS_WebSocket` 只能做**客户端**（`register(id, serviceUri, onMessage, onConnected)` 向外 dial，不能 listen）。所以**必须 she-mcp 监听、扩展连入**。传输方向(谁监听)与协议方向(谁发请求)无关：连上后仍由 she-mcp 发 `GwRequest`、扩展回 `GwResponse`。

## 3. 可靠性设计（逐条对应根因）

| 能力 | 实现 | 修了什么 |
|------|------|----------|
| **请求 id 多路复用** | 每请求带唯一 id，`pending` Map 按 id 匹配；多请求并发在飞 | **消除队头阻塞**：慢 `lib.search` 不再卡住 `sys.context` |
| **每调用硬超时** | 按 lane 取超时(fast 8s/online 20s/slow 30s)，超时 reject + 发 `__cancel__` | 卡死的在线调用返回干净超时，不挂死、不连累后续 |
| **读/写/慢在线分道(lane)** | online/slow op 各自时限，与 fast 隔离 | 在线库慢不拖垮本地读写 |
| **掉线快速失败 + 自动接纳重连** | 扩展断开即 reject 所有在飞；服务端持续监听，扩展重连即恢复 | 不再永久挂起；不依赖重启 Codex |
| **心跳** | `__ping__/__pong__` 探活，丢失即踢连接等重连 | 死连接及时发现 |
| **每写 op 自带回读** | 网关侧写完做一次独立读取(如 `placeComponent`→`getAll`，`importChanges`→`getNetlist`) | 落实"不靠返回值靠回读" |
| **离线优先选型** | `lib.getByLcsc`+本地 `part_cache.json`，搜过的件缓存复用 | **不在热路径做在线并行搜索** → 不再被在线库拖慢/卡死 |

> 诚实说明：she-mcp 仍由 Codex 以 stdio 启动，逃不开"Codex 托管"这层；但**它本身行为良好**(多路复用+超时+分道)，不会再被一个慢调用拖垮整条队列——这才是根因。`eda` 访问落到 JLCEDA 托管的扩展上，稳定。

## 4. 工具表（grounded in references/20）

she-mcp 暴露 **66 个原语** `jlceda_<op>` 工具（OPS 驱动，自动生成）+ **8 个高层复合工具**（本地编排）。原语覆盖原理图/PCB 布局/布线/自动布线/层/网类/制造/菜单的 **create/delete/modify/get/select** 全套：
- 上下文/库：`jlceda_sys_context`、`jlceda_lib_search`/`jlceda_lib_getByLcsc`
- 原理图：`jlceda_sch_placeComponent`/`wire`/`netFlag`/`netPort`/`deleteComponents`/`deleteWires`/`modifyComponent`/`getComponent`/`getAllPins`/`select`/`clearSelect`/`getSelected`/`autoLayout`/`autoRouting`/`erc`/`save`
- PCB：`jlceda_pcb_importChanges`/`setOutlineRect`/**`createOutline`**/**`copperArea`**/`placeComponent`/`createLine`/`createVia`/`mountingHole`/`deleteComponents`/`deleteLines`/`deleteVias`/`deletePads`/`modifyComponent`/`modifyPad`/`select`/`clearSelect`/`startRatline`/`importSes`/`importAutoRouteJson`/`getDsn`/`setLayers`/`getAllLayers`/`createNetClass`/`createDiffPair`/`getAllNets`/`drc`/`save`
- 制造：`jlceda_mfg_gerber`/`cpl`/`netlist`/`bom`/`dxf`
- 菜单/文档树：`jlceda_dmt_openDocument`/`createSchematic`/`createSchematicPage`/`createPcb`/`zoomToAll`、`jlceda_sys_toast`/`sys_log`
- **通用 `jlceda_invoke {path,args,readback?}`** —— 调任意 `eda.<类>.<方法>`，覆盖上面没列到的所有 API（含未来新增），签名查 references/20。
- 外加 `jlceda_status`(本地，永不阻塞)、`jlceda_eval`(需 `SHE_ALLOW_EVAL=1`)。

**高层复合工具（本地算坐标、减 token；模型只给核心参数；见 references/22）**：
`jlceda_sch_autoPlace`(原理图分区+分页+避图框) · `jlceda_pcb_boardOutline`(常见板框+机械孔) · `jlceda_pcb_arrange`(网格摆器件) · `jlceda_pcb_viaStitch`(GND 过孔阵列) · `jlceda_pcb_copperPour`(板框内缩铺铜) · `jlceda_lib_resolveBom`(批量 LCSC→缓存) · `jlceda_mfg_exportAll`(一键全导) · `jlceda_pcb_applyRules`(批量网类/差分)。这些是 she-mcp 本地工具(op=null)，**编排**上面的原语，不进 OPS/扩展。

## 5. 构建 + 安装 + 注册（一次性）

### A. 扩展网关（装进 JLCEDA）
见 `../jlceda-extension/README.md`：克隆官方 `pro-api-sdk`，把本目录 `src/*` + `extension.json` 覆盖进去，`npm install && npm run build` → `build/dist/*.eext`；JLCEDA：高级 → 扩展管理器 → 导入。**启用扩展的"外部交互权限"**（`SYS_WebSocket` 需要它）。每个 JLCEDA 会话点一次 **「SHE 网关 → 启动网关」**。

### B. she-mcp（Node MCP）
```bash
cd she-mcp && npm install && npm run build      # → dist/index.js
```
注册到 `~/.codex/config.toml`：
```toml
[mcp_servers.she-jlceda]
command = "node"
args = ["/Users/apple/.codex/skills/smart-hardware-engineer/she-mcp/dist/index.js"]
[mcp_servers.she-jlceda.env]
SHE_GW_URL = "ws://127.0.0.1:8766/she"
# SHE_ALLOW_EVAL = "1"   # 仅调试时开
```
重启 Codex 让它加载 `she-jlceda` MCP。

## 6. 通道优先级（新）

1. **she-jlceda（自研 MCP ↔ 扩展网关）** —— 首选，最可靠。
2. `jlceda-mcp` —— 兼容/兜底。
3. `easyeda-copilot`(8787) —— 可选助手（选型/LCSC），可有可无。
4. CDP 9222（`cdp_eval.py`）—— **只读**诊断（主世界无 `eda`，不能写）。

## 7. 故障定位

- `jlceda_status` 显示 `connected:false` → 扩展网关没启动：在 JLCEDA 点「启动网关」，或检查外部交互权限。
- 工具超时但 `jlceda_status` connected → 该 op 在 eda 侧慢/卡（多为在线库）；改 `getByLcsc`/缓存，别用 `lib_search`。
- 仍要诊断 JLCEDA 本身：`eda_doctor.py`（环境）+ `cdp_eval.py --probe`（页面/上下文，只读）。

## 8. 传输健壮性（stdio 不被并发/重连掀翻）

实测故障：she-mcp 进程仍活、`8766` 仍 LISTEN，但 Codex 调用全 `Transport closed`，触发于"刚重连后并发多工具"。根因与修法：

| 根因 | 修法（index.ts/logger.ts） |
|------|---------------------------|
| 杂散异步异常（定时器/ws/并发回调）掀翻进程或传输 | 全局 `uncaughtException`/`unhandledRejection` 兜底：记录到 stderr、**不退出**，保持 stdio 服务存活 |
| 写到 **stdout** 的非 JSON-RPC 文本破坏帧 → Codex 关传输 | `console.log` 改道 stderr（防污染源），日志只进文件/stderr |
| eda 返回值含循环引用/BigInt → `JSON.stringify` 抛 → 连累响应 | `safeJson`：循环→`[Circular]`、BigInt→字符串，永不抛 |
| 传输关闭后进程不退 → **僵尸占 8766** | `transport.onclose`/`stdin` EOF → 关网关 + `process.exit(0)` 释放 8766 |
| 每条日志 **同步写盘**，洪峰阻塞事件循环 | logger 改异步缓冲写（250ms 合并）；内存环仍同步即时供 `jlceda_logs` |

**使用规约（双保险）**：刚点"启动网关"/刚重连的头几秒，**先串行** `jlceda_status → jlceda_sys_context → list/open`，
`connected:true` 稳定后再并发；撞 8766 先杀 orphan she-mcp（当前会话的会接管）。已离线自测：异步日志 2000 条主线程 3ms、safeJson 循环/BigInt OK。

## 9. 现状与待联调

脚手架完整、she-mcp 语法/类型干净（npm install 后即可 `npm run build`）。标 `// TODO(verify-live)` 的点需首次接入真实 JLCEDA 校正：`SYS_WebSocket` 确切方法名/外部交互权限字段名、`SYS_Message` toast 名、`EPCB_LayerId` 取值、pad/hole 形状数组——用 references/20 §1 运行时自查逐个确认，**多路复用/超时/分道/回读这套可靠性骨架无需改**。
