# 19 · EDA 环境硬复位（杀死 + 重启）

> ⚠️ 历史/环境参考。**通道已换成 she-jlceda**（见 `21-self-built-mcp.md`），通道健康看 `jlceda_status`，**不再用本文的 8765/8787 判定**（老 jlceda-mcp/easyeda-copilot 已删除）。本文**仍有效的部分**是 JLCEDA/CDP 的**环境**恢复（启动 JLCEDA、CDP 9222、激活可编辑页、anti-throttle）；涉及 8765/8787/copilot 的段落已废弃，忽略即可。

可靠地从环境故障中恢复，**前提：运行本 skill 时本机没有其他进程在用 EDA 软件**（用户已确认）。这个前提很关键——它让我们可以放心强杀，不必担心单写者冲突。

## 1. 目标故障

| 症状 | 根因 | 复位手段 |
|------|------|----------|
| 普通启动的 JLCEDA **没有 CDP 9222 调试端口** | 启动时没带 `--remote-debugging-port` | 杀 JLCEDA → 带 `--remote-debugging-port=9222` + anti-throttle 重启（**可完全自动恢复**） |
| EasyEDA Copilot **8787 工具状态没恢复** | copilot 服务/MCP 卡死或没起来。**8787 独立于 JLCEDA**（实测：JLCEDA+CDP 在线时 8787 仍可 down）| `--copilot-launch` 重启 copilot 服务，或重新初始化 easyeda-copilot MCP（必要时新会话）。**重启 JLCEDA 不能修 8787**。copilot 可选，未恢复**降级继续** |
| 调 copilot 后 8765 **瞬间 error/0 又自恢复 running/1** | 瞬态心跳/状态竞态（不是真故障）；读了**陈旧** status 文件放大了误判 | **去抖**：只读最新 status，多次轮询；窗口内出现过 running 即判瞬态，**不做破坏性恢复** |

## 1.5 首选入口：`scripts/eda_doctor.py`（傻瓜模式，平时只用它）

Codex 平时**只跑这一条**，不直接调下面的 `eda_recover.py`：

```bash
python3 scripts/eda_doctor.py        # 探测→去抖→分级自愈→copilot降级→单一结论
```
它自动：
- 探测 JLCEDA/CDP9222/8765(去抖)/8787；
- **分级自愈**：Tier-A 不杀进程、经 CDP 重新激活可编辑页；不行再 Tier-B 硬复位（调用 `eda_recover.py`）；
- copilot 8787 down → 配了 `copilot_launch` 就重启，否则**降级**（不阻塞）；
- 输出 `READY` / `READY_DEGRADED copilot=off` / `BLOCKED + fix:` 单一结论，并写 `~/.codex/smart-hardware-engineer/eda_state.json`（含 `copilot_available`）。
- 首跑自动生成 `recovery.json` 模板（一次性填 `project`/`tree_document_text`）。

下面的 `eda_recover.py` 是 doctor 的**底层**，仅在需要手动细粒度控制时直接用。

## 1.6 通道架构（根治"通道不稳定"的关键认知）

JLCEDA 有三类控制通道，**稳定性与归属完全不同**：

| 通道 | 归属/生命周期 | 子进程能否修 | 稳定性 |
|------|---------------|-------------|--------|
| `jlceda-mcp`（8765 hub `runtime.js`）| **Codex 托管**的 stdio MCP（`~/.codex/config.toml`）| ❌ 子进程无法重启 | 中（会 stopped）|
| `easyeda-copilot`（8787）| **Codex 托管**的 stdio MCP（`npx easyeda-copilot-mcp`）| ❌ 子进程无法重启 | 中 |
| **CDP 9222** | JLCEDA 自身（Electron 远程调试）| ✅ 完全可控 | 高 |
| 自建扩展（`jlceda-extension/`）| **JLCEDA 加载**的 .eext（非 Codex 托管）| ✅ 我们掌控 | 高（需先构建安装）|

**根因**：8765/8787 都是 Codex 托管的 MCP，进程死了**只有 Codex 能重启**（新会话）。
`eda_doctor` 是子进程，**杀重启 JLCEDA 修不了它们**——所以 doctor 现在：
1. **readiness 只看"写通道是否可用"**（hub `running`=桥已连 clients>0，或 copilot 健康）。
   **任一通道可用就绝不重启/激活/动 JLCEDA**（桥已连本身即证明在可编辑页，不做任何页面检测）。
   ⚠️ 血的教训：曾用 CDP 页面检测当门，误报 `可编辑页=off`，把 hub=running+copilot=on 的**正常工作态硬复位**、桥被杀断。已删除该门。
2. 用**还活着的那个通道**（8765 或 8787 任一）→ `READY` / `READY_DEGRADED`；
3. 两个 Codex MCP 都 down、但 JLCEDA/CDP 正常 → `NEEDS_RESTART`（重启 Codex），不死循环；
4. 只有 `not cdp or not jlceda`（环境真坏）才冷启动硬复位——此时没有可破坏的工作态。
5. 需要激活页时走 CDP（`Input.dispatchMouseEvent`，**不需要 macOS 辅助功能权限**）；坐标兜底的
   osascript 需要权限（否则报 "osascript 不允许辅助访问 -1719"）→ 优先 CDP；CDP 项目树文本用**包含匹配**（'P1' 命中 'P1.Schematic1'）。

**绝不**手动独立启动 `easyeda-copilot-mcp`：它会与 Codex 的实例抢 8787（典型报错
"Another easyeda-copilot-mcp process may already be using this port"）。因此 `recovery.json`
的 `copilot_launch` **必须留空**；8787 被 squatter 占住时跑 `eda_doctor.py --cleanup-ports` 清掉，再重启 Codex。

### 不重启也能干活：CDP 直连（`scripts/cdp_eval.py`）

两个 MCP 都 down、又不想重启 Codex 时，用 CDP 9222 直连 JLCEDA：
```bash
python3 scripts/cdp_eval.py --probe                      # 探测扩展API global eda 在哪个上下文 + 当前页
python3 scripts/cdp_eval.py --expr "eda.dmt_Pcb.getCurrentPcbInfo()" --json
```
- 若 `--probe` 显示 `typeof eda = object` → 可经 CDP 直接调 `eda.*` 读写，**完全不依赖 8765/8787**。
- 若 `eda` 在主世界为 `undefined`（曾观察到只暴露 legacy SCH 对象）→ CDP 只能读页面信息；写仍需 8765/8787 或**自建扩展**（最稳的长期方案，见 `../jlceda-extension/`）。

### 长期最稳：自建扩展
要彻底摆脱"Codex 托管 MCP 不稳"，把 `jlceda-extension/`（JLCEDA 加载、暴露自有本地网关）编译安装一次。它由 JLCEDA 托管、随 JLCEDA 存活，driver 直连其网关，不受 Codex MCP 生命周期影响。

## 2. 底层工具：`scripts/eda_recover.py`

```bash
# 预演（默认，仅盘点+计划，不动任何进程）
python3 scripts/eda_recover.py --dry-run

# 真正硬复位（--sole-user 是"本机无其他 EDA 进程"的确认，必需）
python3 scripts/eda_recover.py --execute --sole-user \
  --project /path/to/project.eprj2 \
  --tree-document-text <可见的原理图或PCB名>

# 若 copilot 是独立可启动服务，提供重启命令与健康检查
python3 scripts/eda_recover.py --execute --sole-user \
  --project ... --tree-document-text ... \
  --copilot-launch "<启动 copilot 服务的命令>" \
  --copilot-health-url http://127.0.0.1:8787/health
```

配置可写入 `~/.codex/smart-hardware-engineer/recovery.json`（见 `assets/recovery-config-example.json`），免去每次传参。

## 3. 复位流程（execute 模式）

```
[0] 盘点：LCEDA-Pro 进程 + 端口 9222/8787/8765/7655（监听与持有者 PID）
[1] 停止：
     a. 杀 JLCEDA(LCEDA-Pro)  TERM→KILL   （--copilot-only 时跳过）
     b. 释放 8787 上卡死的 copilot 持有者（8787 与 JLCEDA 独立，可能是卡死的 copilot 服务进程）
     c. 默认【保留】jlceda-mcp hub(8765/7655)  ← 见 §4 红线
[2] 重启 JLCEDA：带 --remote-debugging-port=9222 + anti-throttle、打开工程、
     激活可编辑页（复用 jlceda_preflight.py 的 CDP 逻辑）→ 这步只修 CDP/9222 与 8765 桥客户端
[3] 恢复 copilot 8787（独立于 [2]）：
     - 配了 --copilot-launch 就执行重启 copilot 服务；否则报"需配置启动命令/重新初始化 MCP"
     - **不要指望 [2] 的 JLCEDA 重启修好 8787**
     - copilot 是【可选】：未恢复不阻塞，主流程走 jlceda-mcp + 扩展API
[4] 验证（去抖）：
     - CDP 9222 有 page target ✓
     - 8765 hub 做 --debounce 次轮询、**只读最新 status**：窗口内出现过 running/1 即判
       running/transient（非真故障）；持续 error 且端口在听 → error_listening（让 agent 调 eda_context 实证）
     - 8787 copilot：监听/健康为加分项，down 则降级（不计入核心失败）
     - **核心绿（CDP + 8765）即放行**；随后 agent 调一次 eda_context 确认工程/页一致再写
```

## 4. 安全红线：不要误杀 Codex 托管的 jlceda-mcp hub

`jlceda-mcp` 的 hub（监听 8765/7655 的 **node** 进程）是 **Codex 以 stdio 托管的 MCP**。
**杀它会切断本会话的 jlceda-mcp 工具**，得新开会话才能恢复。

- 桥的「客户端」其实在 JLCEDA 渲染进程里；只要**重启 JLCEDA + 激活可编辑页**，`bridgeClientCount` 就会从 0 恢复，**无需动 hub**。
- 因此默认**保留 hub**。只有显式 `--reset-hub` 才清理它（会要求新开会话/重连，慎用）。
- 8787 的 copilot 与此不同：JLCEDA 一旦被杀，渲染端的 copilot 服务即失效，8787 上的残留持有者是孤儿，清理是安全的。

## 5. 何时触发

- 运行前 `capability_audit.py` 或 `check_jlceda_bridge.py` 报告：9222 不可达、8787 未恢复、`bridgeClientCount=0`。
- 写操作中途桥掉线、CDP 不可用、copilot 工具调用超时且重试无效。

按 `01-orchestration-loop.md` 的根因四分类，这属于「桥/环境」类——**先硬复位，再继续**，不要在坏环境上反复重试写操作。

## 6. 验证判据（复位成功）

- `http://127.0.0.1:9222/json/list` 有 `type=page` 且带 `webSocketDebuggerUrl` 的目标（CDP 就绪）。
- 8787 监听（配了 health-url 则 health 通过）。
- 8765 监听且最新 status 的 `bridgeClientCount>0`。
- agent 另跑一次 `eda_context`：`currentProjectInfo.friendlyName` 与当前文档=目标。

任一不满足 → 看脚本 ❌ 项；copilot 仍不恢复时配置 `--copilot-launch` 或重新初始化 `easyeda-copilot` MCP（必要时新开会话）。

## 7. 常见错误

- **没带 `--sole-user` 就指望强杀**：脚本会拒绝执行（安全门）。确认独占后再加。
- **为修 8787 顺手杀了 8765/7655 hub**：切断了本会话的 jlceda-mcp。默认别杀，用 `--reset-hub` 要清楚后果。
- **重启后没激活可编辑页**：桥只在可编辑的原理图/PCB 页连接，`bridgeClientCount` 仍是 0。必须 `--tree-document-text` 激活。
- **只看 status JSON 判健康**：它会过期。脚本同时查端口监听与 CDP page target；写前再 `eda_context` 实证。
- **指望重启 JLCEDA 修 8787**：实测 8787 独立于 JLCEDA，重启 JLCEDA 不会让 8787 回来。要么 `--copilot-launch`，要么重新初始化 copilot MCP/新会话。
- **把瞬态 error/0 当真故障**：调 copilot 后 8765 可能瞬间 error/0 再自恢复 running/1。读了**陈旧** status 文件会放大误判。只读最新文件 + 去抖；瞬态不做破坏性恢复。
- **interleave copilot 与 jlceda 写**：两者可能共用 JLCEDA 渲染端，交错调用会瞬时拖停桥心跳。串行化，且每次 copilot 调用后回验 jlceda 桥再继续写。

## 8 · copilot 可选与隔离（这才是"彻底解决不稳定"的关键）

不稳定的根来自"**让主流程依赖/交错一个易抖的可选工具**"。彻底解法是把 copilot 隔离成纯可选：

1. **能力分级**：核心设计-制造闭环**只依赖** `jlceda-mcp` + 扩展API + CDP/9222；`easyeda-copilot`(8787) 仅作锦上添花（选型提示、自然语言电路建议）。
2. **健康门控**：用 copilot 前先探 8787；down 就置会话标志"copilot 不可用"，把所有原计划用 copilot 的步骤路由到 jlceda-mcp/扩展API 兜底，**不报错、不阻塞**。
3. **隔离调用**：不与 jlceda 写操作交错；copilot 调用单独成步，调用后回验 jlceda 桥（`eda_context` + 去抖 hub 判定）再继续。
4. **失败即降级**：copilot 调用异常/超时 → 记 negative 经验 → 本轮停用 copilot → 继续。绝不让它把整轮拖垮。

落到脚本：`eda_recover.py` 的最终判定**核心绿（CDP+8765）即放行**，8787 down 只标降级；并提供 `--copilot-only` 单独修 8787、`--debounce` 去抖 8765。
