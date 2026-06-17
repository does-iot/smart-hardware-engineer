# L1 Playbook · 通道 + 环境（she-jlceda + JLCEDA/CDP）

> domain: bridge, jlceda-control
> 唯一 JLCEDA 写通道 = **she-jlceda**（she-mcp ↔ 扩展网关）。
> 老的 `jlceda-mcp`(8765) / `easyeda-copilot`(8787) 已于 2026-06-16 替换并删除，相关旧经验已清理。

## ❌ she-mcp 仍活+仍监听 8766 但 Codex 调用全 "Transport closed" → stdio 传输被掀翻（已加固）
故障：进程活、`127.0.0.1:8766` 仍 LISTEN，但 Codex↔she-mcp 的 **stdio MCP 传输死了**；高概率触发=**刚重连后并发调多个 she-jlceda 工具**。
根因四类：①杂散异步异常无全局兜底；②任何写到 **stdout** 的非 JSON-RPC 文本破坏帧→Codex 关传输；③传输关闭后进程不退→**僵尸占 8766**（下次重启撞端口）；④每条日志 **同步写盘**，洪峰阻塞事件循环。
修法(index.ts/logger.ts)：全局 `uncaughtException/unhandledRejection` 兜底**不退出**；`console.log` 改道 stderr；`safeJson` 防循环引用/BigInt 抛错；`transport.onclose`/stdin EOF → **干净退出释放 8766**；日志改**异步缓冲写**，扩展端 `op✓` 不转发大 readback。
使用规约(belt&suspenders)：**刚重连阶段先串行** `status → sys_context → list/open`，稳定后再并发；撞 8766 先杀 orphan she-mcp。confidence 0.9
tags: transport-closed, stdio, zombie-port-8766, concurrency, reconnect, hardening
evidence: L0-20260617-she-jlceda-transport-closed-after-parallel-tools

## ✅ 唯一写通道：she-jlceda（多路复用+超时+分道+回读+离线选型）
`she-mcp/`(Node MCP，Codex stdio) ↔ `jlceda-extension/`(JLCEDA 内网关，跑在 eda 上下文)。
对比已删除的现成 jlceda-mcp：现成那种是单一串行队列，一个在线库搜索(`component_select`/`lib.search`)卡住后续全超时(队头阻塞)。
she-jlceda：**请求 id 多路复用**(并发在飞、无队头阻塞)、**每调用硬超时**(fast8s/online20s/slow30s)、读写慢在线分道、**每写回读**、**离线优先选型**。用 `jlceda_*` 工具。见 references/21。confidence 0.92
tags: she-jlceda, head-of-line, multiplex, timeout, no-online-in-hotpath

## ❌ 重连绝不复用同一个 WS id（官方语义：同 id 活跃时 register 是空操作）
官方 `SYS_WebSocket` 仅 close/register/send，**无 onClose/onError**；register 文档明确："**不要尝试相同 ID 不同参数的连接**，若该 ID 已有活跃连接，参数变更不会生效"。
自酿 bug(v0.2)：重连用同一个 id `close`+`register`，close 异步→旧连接还活着时同 id register 变空操作 → "**老连接还在、新的建不了**"；又用 onConnected 判活 → 每 3s 空重注册 → "**不断重连**"。
修法(v0.3)：① **每次重连用全新 WS id**(`she-gw-1/2/3…`)并先 close 旧 id；② **判活=收到任意消息**(含 she-mcp 每 10s 的 __ping__)，25s 窗口内有消息就绝不重连(不再依赖 onConnected)；③ 只有真静默才换新 id 重拨且有节流。she-mcp 端 pong 容忍放宽到 20s。confidence 0.95
tags: sys_websocket, same-id-noop, reconnect, unique-id, no-churn
evidence: 官方 register 文档 + 现场"不断重连/老连接还在新连不上"

## ✅ register 回调签名：receiveMessageCallFn(event: MessageEvent) / connectedCallFn()
`register(id, serviceUri, receiveMessageCallFn?, connectedCallFn?, protocols?)`：消息回调收 `MessageEvent`，取 `event.data`；连接回调无参。判活用"收到任意消息"最稳(onConnected 不一定可靠)。confidence 0.9
tags: sys_websocket, callback-signature, MessageEvent

## ✅ SYS_WebSocket 只能做客户端 → she-mcp 监听、扩展 dial 进来
`SYS_WebSocket.register(id, serviceUri, onMessage, onConnected)` 是客户端 API(向外 dial,不能 listen)。
所以**she-mcp 监听 127.0.0.1:8766/she，JLCEDA 扩展连入**。传输方向(谁监听)与协议方向(谁发请求)无关：连上后仍 she-mcp 发 GwRequest、扩展回 GwResponse。confidence 0.9
tags: sys_websocket, client-only, listener

## ✅ 通道健康看 jlceda_status；写操作护栏
报"通道/环境"错时：先 `jlceda_status`。`connected:false` → 扩展网关没起：JLCEDA 里点「SHE 网关 → 启动网关」(或检查扩展"外部交互权限")。
`connected:true` 但某调用超时 → 该 op 在 eda 侧慢(多为在线库)：改 `lib.getByLcsc`/缓存，别用 `lib.search`，别在坏环境反复重试。confidence 0.85
tags: jlceda_status, write-guard, health

## ✅ 选型离线优先：getByLcsc + 本地缓存，别在热路径在线并行搜
在线库搜索慢且会拖慢通道。BOM 的 LCSC/MPN 在设计阶段(离线)定好 → 放置时 `lib.getByLcsc([lcsc])`(确定性)，
结果存 `~/.codex/smart-hardware-engineer/part_cache.json` 复用；`lib.search` 仅单关键词、慢道、时限内拿不到就回缓存。绝不用并行候选器。confidence 0.85
tags: sourcing, offline-first, part-cache, getByLcsc

## ✅ 环境(JLCEDA/CDP)异常跑 eda_doctor.py（只管环境，不管通道）
JLCEDA 没起/CDP 9222 不可用/没停在可编辑页 → `scripts/eda_doctor.py`(冷启动/激活页/anti-throttle)。
注意：通道健康现在看 `jlceda_status`，不是 doctor 的 8765/8787 判定(那些已废)。不要手动 lsof/杀重启，交给 doctor。confidence 0.8
tags: doctor, env, jlceda, cdp

## ✅ CDP 激活可编辑页最可靠（V3.2.149 实测）
干净启动 Electron 带 `--remote-debugging-port=9222`，CDP 定位项目树文本、`Input.dispatchMouseEvent` 行中心点击。
固定屏幕坐标与合成 DOM MouseEvent 都可能"看似点中却没打开页"。`Input.dispatchMouseEvent` **不需要** macOS 辅助功能权限。confidence 0.9
tags: cdp, activation

## ✅ CDP 定位项目树文档用包含匹配，不要精确匹配
`tree_document_text='P1'` 精确匹配失败(真实节点是 'P1.Schematic1')。先精确、找不到再包含匹配(取最短命中)，并搜 span/div/a/li。
坐标兜底的 osascript 需辅助功能权限(否则报 "osascript 不允许辅助访问 -1719") → 优先 CDP。confidence 0.85
tags: cdp, tree-activation, substring, accessibility

## ✅ 干净启动 + 进程匹配要 app 专用
需要重启 JLCEDA 时从干净进程开始：`pgrep -x LCEDA-Pro`→`pkill`→`open -n`。进程匹配只认 app 名，别用宽 `lceda` 匹配误杀别的运行时。confidence 0.85
tags: process, clean-start

## ✅ anti-throttling flags 防后台冻结
Chromium 节流会在窗口被遮挡/失焦时冻结 renderer 定时器。启动 JLCEDA 带 `--disable-background-timer-throttling`/`--disable-backgrounding-occluded-windows`/`--disable-renderer-backgrounding`。confidence 0.85
tags: throttle, renderer

## ❌ 不要用页面检测(CDP title/editor)作为破坏性动作的门
自酿事故：把"页面检测"当 env 门，误报后硬复位杀掉了正常工作的 JLCEDA。
铁律：**readiness 以"通道是否可用"为准**(`jlceda_status` connected)，可用就**绝不重启/激活/动 JLCEDA**。硬复位只在 JLCEDA 没起/CDP 不可用(环境真坏)时做。confidence 0.95
tags: doctor, no-destructive-gate, channel-first

## ✅ CDP 只读兜底（主世界无 eda → 不能写）
`scripts/cdp_eval.py --probe` 经 CDP 9222 直连 JLCEDA。实测主世界 `eda` 为 undefined(只暴露 legacy SCH) → CDP 只能**读**页面信息，**不能写**。
写一律走 she-jlceda(扩展跑在 eda 上下文)。CDP 仅作只读诊断/页面激活。confidence 0.85
tags: cdp-eval, read-only, no-eda-in-mainworld

## ✅ frontmost 校正再做坐标点击
坐标点击前 `osascript -e 'tell application "System Events" to set frontmost of process "LCEDA-Pro" to true'`，必要时 `screencapture` 确认。display name `嘉立创EDA(专业版)` 作 AppleScript 目标可能失败，用进程 `LCEDA-Pro`。confidence 0.85
tags: frontmost, macos
