# jlceda-extension · SHE 控制网关（JLCEDA 托管的稳定 WebSocket 网关）

本扩展导入 **嘉立创EDA 专业版（JLCEDA Pro）**，在编辑器上下文里运行一个 `SYS_WebSocket`
本地网关。我们的 **she-mcp** 连接它来选型/放置/连线/导入/布线/导出/回读：每条命令在
`eda.*` 上下文里执行，并**回读**确认效果。

## 为什么用它（而不是 Codex 托管的 jlceda-mcp）

| | she-mcp ↔ **本扩展网关** | Codex 托管的 jlceda-mcp |
|---|---|---|
| 进程归属 | **运行在 JLCEDA 内**，随 JLCEDA 常驻 | Codex 子进程，生命周期受 Codex 节流/重启影响 |
| 稳定性 | 编辑器内直连 `eda.*`，无第三方桥 | 经第三方桥，易受节流/瞬断 |
| 并发可靠性 | **按 id 多路复用 + 并发在飞**，慢 op 不阻塞快 op | 易队头阻塞（一个在线库搜索卡住整条队列） |
| 回读 | 每个写 op 自带独立回读快照 | 依赖返回值，常误判 |

本网关是**稳定面**：she-mcp 优先连它；jlceda-mcp 可作兜底。两者不冲突。

## 可靠性核心（修复队头阻塞）

`gateway.ts` 对每条到达的 `GwRequest` **独立并发处理**：收到消息立即派发给 handler，
**不 await 它就继续读下一条**；handler 的 promise resolve 时再按 `id` 回发 `GwResponse`。
因此一个慢在线 op（`lib.search`）不会卡住后面的 fast op。

控制帧：
- `__ping__` → 回 `__pong__`（探活）。
- `__cancel__`（`params.target`）→ best-effort 软放弃该 id 的在飞响应（eda 无原生取消，
  只能不再回发响应，不能中断底层在线请求）。

每个**写操作**都带 `readback`（一次与写入相互独立的读取，如 `placeComponent` 后 `getAll`
计数、`importChanges` 后 `getNetlist`）。出错时 `ok:false` 并附 `rootcause` 分类
（`schematic|netlist|placement|bridge|library|timeout`）。

## 文件结构

```
jlceda-extension/
├── extension.json        # 扩展清单（菜单 startGateway/stopGateway + 外部交互权限）
├── src/
│   ├── protocol.ts       # 共享协议类型（GwRequest/GwResponse/CTRL/OPS），自包含拷贝
│   ├── handlers.ts       # OPS → eda.* 派发表；每个写 op 带独立回读
│   ├── gateway.ts        # WS 连接 + 并发派发 + ping/cancel + token
│   └── index.ts          # 入口：startGateway() / stopGateway()
└── README.md
```

> `src/protocol.ts` 与 `../she-mcp/src/protocol.ts` 是同一份契约的两份拷贝（**不跨包 import**）。
> 改协议时两边都要改。

## 构建环境（官方要求）

- Node.js ≥ 20.5.0、Git、VS Code（推荐）。
- 官方 SDK：`pro-api-sdk`（gitee 或 github easyeda），类型定义 `@jlceda/pro-api-types`。

## 构建步骤（基于官方 pro-api-sdk，把本目录 src 覆盖进去）

```bash
# 1) 取官方 SDK（二选一）
git clone --depth=1 https://gitee.com/jlceda/pro-api-sdk.git
# git clone --depth=1 https://github.com/easyeda/pro-api-sdk.git
cd pro-api-sdk

# 2) 用本目录的 extension.json 与整个 src/ 覆盖 SDK 对应文件
cp /path/to/jlceda-extension/extension.json ./extension.json
cp -R /path/to/jlceda-extension/src/*       ./src/
#   覆盖后 src/ 应包含 index.ts / gateway.ts / handlers.ts / protocol.ts

# 3) 安装依赖并构建（中国大陆可在 .npmrc 取消注释 npmmirror 源）
npm install
npm run build           # 首次 build 会自动生成 uuid；产物在 build/dist/*.eext
```

> 标了 `// TODO(verify-live)` 的地方是按官方文档写的 best-effort（多数 eda.* 标 BETA，
> 签名可能随版本变）。首次接入真实编辑器后，用 references/20 §1 的运行时自查
> （api_search / cdp_eval / 官方方法详情页）逐个校正即可，dispatch/并发逻辑无需改。

## 安装到 JLCEDA（V3）

顶部菜单 → **高级** → **扩展管理器...** → **导入** → 选择 `build/dist/*.eext`。
（V2 路径：设置 → 扩展 → 扩展管理器 → 导入扩展）

导入后在 `home/sch/pcb` 头部菜单出现 **「SHE 网关」**，含「启动网关 / 停止网关」。

### 必须：启用扩展的「外部交互权限」

`SYS_WebSocket` 的 `register/send/close` **需要扩展启用外部交互权限**，否则始终 `throw`。
在扩展管理器里为本扩展开启该权限（或确认 `extension.json` 的相应声明已生效）。

## 使用（每个 JLCEDA 会话点一次）

1. 启动 JLCEDA，打开目标工程（确保有可编辑的原理图/PCB 页）。
2. 头部菜单 **「SHE 网关」→「启动网关」**，看到 toast：
   `网关已启动 ws://127.0.0.1:8766/she`。
   网关随 JLCEDA 常驻——**整个会话只需点这一次**；关闭/重启 JLCEDA 后需再点一次。
3. she-mcp 连接 `ws://127.0.0.1:8766/she` 即可下发命令。
4. 结束时可在同一菜单点「停止网关」（一般无需，关闭 JLCEDA 即停）。

## 安全

- 只在回环 `127.0.0.1` 通信。
- 可选一次性 `token`（在 `index.ts` 的 `startGateway` 里设置，并同步给 she-mcp）。
- 逃生舱 `eval` 默认**关闭**（`allowEval=false`）；仅调试时显式开启。
- 写操作前由 she-mcp 负责单写者协调与 checkpoint；写后由网关回读确认。
