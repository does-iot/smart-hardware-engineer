# she-jlceda-mcp · 可靠的自建 JLCEDA MCP 服务器

一个用 Node/TypeScript 自建的 **stdio MCP 服务器**，由 Codex 启动；它通过一条 WebSocket
连到运行在 JLCEDA 专业版内部的**自建扩展网关**（`../jlceda-extension/`，那里才有 `eda.*` 扩展 API），
把 MCP 工具调用转成网关 op，由网关在 `eda.*` 上下文里执行并**回读**结果。

> 网关地址默认 `ws://127.0.0.1:8766/she`，可用环境变量 `SHE_GW_URL` 覆盖。

---

## 1. 它修了什么：根治"队头阻塞"

### 你遇到的故障
现成的 `jlceda-mcp` 把所有调用塞进**一条串行队列**。当你做选型时，一次
`component_select` / 在线库搜索（`lib.search`）要走在线接口，**慢且偶尔超时**。
由于是串行队列，这一个慢调用把后面**所有**请求都堵死——上下文查询、放置器件、ERC……
全卡在它后面排队，最终整条 MCP 通道假死、超时、需要重启。这就是典型的
**head-of-line blocking（队头阻塞）**：队首一个慢请求阻塞了整队。

### 本服务器如何根治
四个互相配合的机制（实现见 `src/gateway.ts`）：

1. **请求 id 多路复用 / 无队头阻塞**
   所有请求复用**同一条** WebSocket，每个请求带唯一 `id`；响应回来后按 `id` 在
   `pending` Map 里匹配回各自的 Promise。**任意多请求可同时在飞**。每个 MCP 工具 handler
   各自独立 `await gateway.request(...)`，**从不共享串行队列**。
   于是一个慢的 `lib.search`（slow 道）在飞时，`sys.context`、`sch.placeComponent`（fast 道）
   照样并发完成、立即返回——**慢调用再也堵不住别人**。

2. **每调用硬超时**
   每个请求按其 `lane` 取 `DEFAULT_TIMEOUT_MS[lane]`（fast 8s / online 20s / slow 30s，
   可用工具参数 `timeoutMs` 覆盖）。超时即**立刻 reject 一个清晰错误**，并向网关发
   `__cancel__` 控制帧请求中止该 op——不会无限等待、不会拖死后续调用。

3. **自动重连 + 心跳**
   WS 客户端用指数退避自动重连；每 ~10s 发 `__ping__` 期待 `__pong__`，窗口内无 pong
   就主动断开重连。**断开的瞬间立即拒绝所有在飞请求**（reconnect error），让调用方
   **快速失败而不是挂死**——这是"假死需重启"的另一半根因，一并根治。

4. **分道（lane）隔离**
   op 按 `fast / online / slow` 标注 lane，各自用不同超时。慢在线 op 有自己**更宽**的时限，
   既不会被 fast 道的短超时误杀，也因为并发多路复用而**不占用、不拖累** fast 道。

### 离线优先选型缓存（再砍一刀慢在线库）
即便有了多路复用，反复打慢在线库本身也是浪费。`src/partcache.ts` 把
**解析过一次的完整搜索项**（`ILIB_DeviceSearchItem`）持久化到
`~/.codex/smart-hardware-engineer/part_cache.json`：

- `jlceda_lib_getByLcsc`：先查缓存，命中即**离线返回**（不打网关、零延迟）；未命中才走在线库，
  拿到后立即写缓存。
- `jlceda_sch_placeComponent`：可只传 `lcsc` / `cacheKey`，服务器从缓存取完整 item 再放置 →
  **放置永远走 fast 道、确定性、可离线**，再也不会因放置去回打慢在线库。

口诀：**在线解析一次，缓存永久复用**。

---

## 2. 暴露的工具

- `OPS`（见 `src/protocol.ts`）里每个 op 各一个工具，命名 `jlceda_<op 把 . 换成 _>`，
  例如 `sch.placeComponent` → **`jlceda_sch_placeComponent`**、`lib.search` → **`jlceda_lib_search`**。
  每个工具的 JSON input schema 取自 `references/20-jlceda-api-reference.md` 的参数名。
- `jlceda_status`：返回网关连接状态、在飞请求数、缓存条目数（**纯本地、永不阻塞**），
  用于诊断"网关是否起来了"。
- `jlceda_eval`：逃生舱，在 `eda` 上下文执行任意 JS。**默认禁用**，需 `SHE_ALLOW_EVAL=1` 才放行。

返回内容统一是一段 JSON 文本：`{ ok, result, readback?, meta?, error?, rootcause? }`。
写操作的 `readback` 是网关侧一次**独立读取**的快照（"不靠返回值，靠回读"）。

---

## 3. 构建

```bash
cd she-mcp
npm install      # 安装 @modelcontextprotocol/sdk、ws 及类型
npm run build    # tsc → 产物在 dist/
# 自检（可选）：
node dist/index.js   # 应打印 "[she-mcp] started; gateway=ws://127.0.0.1:8766/she; ..."（到 stderr）
```

> 没装 JLCEDA 扩展网关时进程也能起来；工具调用会返回清晰的"网关未连接"错误，提示你先启网关。

---

## 4. 在 Codex 注册

编辑 `~/.codex/config.toml`，加一段（把 `<abs>` 换成本仓库的绝对路径）：

```toml
[mcp_servers.she-jlceda]
command = "node"
args = ["<abs>/smart-hardware-engineer/she-mcp/dist/index.js"]

[mcp_servers.she-jlceda.env]
# 网关地址（默认即此值，可改）
SHE_GW_URL = "ws://127.0.0.1:8766/she"
# 逃生舱 eval（默认关；需要时再设为 "1"）
# SHE_ALLOW_EVAL = "1"
```

注册后重启 Codex，即可看到 `jlceda_*` 工具。

---

## 5. 前置依赖：必须先装并启动扩展网关

本 MCP 只是客户端；真正执行 `eda.*` 的是 **JLCEDA 扩展网关**。请先到
**`../jlceda-extension/`** 按其 README 把扩展装进 JLCEDA 专业版并**启动网关**
（在编辑器里跑 `startGateway()`，它用 `SYS_WebSocket` 在 `127.0.0.1:8766` 起服务端）。

启动顺序：

1. 打开 JLCEDA 专业版，确保已打开目标工程/原理图页/PCB。
2. 安装并启动 `../jlceda-extension/` 的网关（监听 `ws://127.0.0.1:8766/she`）。
3. 启动 Codex；本 MCP 自动连接并保持心跳/重连。
4. 用 `jlceda_status` 确认 `gateway.connected = true`。

> 两端共享同一份协议契约 `src/protocol.ts`（`GwRequest/GwResponse/CTRL/OPS/DEFAULT_TIMEOUT_MS`），
> 扩展侧持有等价拷贝。改协议时务必两端同步。

---

## 6. 文件一览

| 文件 | 作用 |
| --- | --- |
| `src/protocol.ts` | **共享契约**：请求/响应/控制帧/op 清单/默认超时（两端同源） |
| `src/gateway.ts` | WS 客户端：连接/重连/心跳/`request()`/取消/`pending` 多路复用/超时/`status()` |
| `src/partcache.ts` | 离线优先选型缓存（`get/store/has/list`，键为 LCSC/MPN） |
| `src/tools.ts` | MCP 工具清单（每 op 一个 + `jlceda_status` + `jlceda_eval`）+ 缓存集成 |
| `src/index.ts` | MCP stdio 服务器（`tools/list` + `tools/call` 并发派发） |

---

## 7. 故障排查

- **工具返回 "gateway not connected"**：扩展网关没起。回到第 5 节，确认 JLCEDA 内已 `startGateway()`，
  再用 `jlceda_status` 看 `connected`。
- **某调用 timeout**：该 op 超出其 lane 时限；在线/慢操作请耐心或传更大的 `timeoutMs`；
  注意这**不会**影响其它并发调用。
- **放置报 "part not in offline cache"**：先用 `jlceda_lib_getByLcsc` 在线解析一次（会自动缓存），
  再放置。
- **日志在哪**：MCP 用 stdout 通信，所有日志走 **stderr**（前缀 `[she-mcp]`）。
