# Smart Hardware Engineer · 智能硬件工程师

> 自然语言驱动的**端到端硬件设计** skill，面向 **嘉立创EDA 专业版（JLCEDA / EasyEDA Pro）**。
> 把硬件需求变成连通的原理图、布好线的 PCB、DRC/ERC 干净的制造文件（Gerber/BOM/CPL）与可选固件——
> 无人值守、自检闭环、自我改进。

> **TL;DR (English).** An AI-agent skill that turns natural-language hardware requirements into a connected
> schematic, a routed PCB, and DRC/ERC-clean manufacturing files in JLCEDA / EasyEDA Pro. It ships a
> **code-first design IR**, a **self-built reliable control channel** (a Node/TS stdio MCP ↔ a JLCEDA-hosted
> WebSocket gateway running in the `eda.*` context), **token-saving high-level encapsulations** (schematic
> auto-layout, board-outline shapes, copper pour, BOM batch-resolve, one-shot manufacturing export),
> **API-driven menu/document control** (no fragile pixel-clicking), **observability logs**, **layered memory**,
> and **self-healing**. Built to run under Codex / agentic coding tools. MIT-licensed.

![license](https://img.shields.io/badge/license-MIT-green)
![editor](https://img.shields.io/badge/EDA-JLCEDA%20Pro-blue)
![runtime](https://img.shields.io/badge/runtime-Node%E2%89%A520.5%20%7C%20Python%E2%89%A53.10-informational)

---

## 为什么做这个

让 AI 直接、稳定地“开 EDA、画原理图、布 PCB、出制造文件”，难点不在“会不会调 API”，而在**可靠性**：
现成 MCP 易**队头阻塞**、**瞬断挂死**；GUI 菜单是 Electron 套壳的 Web 渲染、配合 HiDPI 坐标错位导致**像素点又慢又不稳**；
模型逐条算坐标/发命令则**费 token 又易错**。本 skill 针对这些痛点逐一根治。

## ✨ 核心特性

- **代码优先 IR（设计中间表示）+ 离线校验 + 确定性驱动**：先把设计写成可校验的 JSON IR，再确定性地落到 EDA，可复现、可回滚。
- **自研可靠通道 `she-jlceda`**：`she-mcp`（Node/TS stdio MCP）↔ `jlceda-extension`（跑在 JLCEDA `eda.*` 上下文的 WebSocket 网关）。
  - 请求 **id 多路复用**（无队头阻塞）、**每调用硬超时**、读/写/慢在线**分道**、**每写回读**、**离线优先选型缓存**、**唯一 id 自动重连**。
  - **stdio 传输加固**：全局异常兜底、stdout 防污染、结果安全序列化、传输关闭即干净退出释放端口——并发/重连不再掀翻通道。
- **高层本地封装（少发命令、省 token）**：模型只给核心参数，本地算好几何/坐标/孔位再一次落图——
  原理图**自动布局**（按功能分区 + 网格 + **避开图框/标题块** + 自动分页）、常见**板框**（rect/rounded/circle/obround/**86 型盒**/poly）+ 机械孔阵列、
  PCB 网格摆放、**GND 过孔缝合**、**铺铜**、**批量 BOM 解析**、**一键制造导出**、**批量网类/差分规则**。
- **API 驱动菜单/开文档**：用 `eda.*` API 按 UUID 寻址 + 回读确认，**取代不可靠的像素点项目树/菜单**。
- **日志可观测**：扩展把 `eda` 侧运行情况经 `__log__` 上报，`she-mcp` 落盘并由 `jlceda_logs` 工具即时读取——排障不靠猜。
- **分层网络化记忆（L0/L1/L2）+ 蒸馏**：实战经验沉淀为 playbook 与原则，越用越聪明。
- **能力自评 / 自我扩展 / 环境自愈**：`capabilities.yaml` 自知之明；`eda_doctor.py` 一键环境自愈。
- **输入适配器**：PDF 原理图导入、`.brd` 板文件读取。

## 🏗 架构

```
需求 → 澄清/方案 → 代码优先 IR ──校验──┐
                                      ▼
Codex/Agent ──stdio MCP──► she-mcp ──WebSocket(127.0.0.1:8766)──► jlceda-extension 网关
            jlceda_* 工具    (Node/TS)    she-mcp 监听 / 扩展 dial 进   (跑在 JLCEDA eda 上下文)
                               │                                         │
                       本地算几何/坐标                              直接调 eda.* + 回读
                       (layout/geometry/composites)                 (原理图/PCB/制造/菜单)
```

> 关键事实：官方 `SYS_WebSocket` 只能做**客户端**，所以 **she-mcp 监听、扩展 dial 进来**；连上后仍由 she-mcp 发请求、扩展回响应并**回读**确认。

## 📁 目录结构

```
smart-hardware-engineer/
├── SKILL.md              # 给 agent 读的 skill 元数据/流程
├── references/           # 专业知识库 + JLCEDA API 内化 + 各专题(01..23)
├── ir/                   # 代码优先设计 IR（schema/示例）
├── she-mcp/              # 自研可靠 MCP（Node/TS）：网关客户端 + 工具 + 本地封装 + 日志
│   └── src/{gateway,tools,composites,layout,geometry,logger,partcache,protocol,index}.ts
├── jlceda-extension/     # JLCEDA 扩展网关（跑在 eda 上下文）：handlers/gateway/protocol
├── scripts/              # Python：IR 校验、环境自愈、PDF/.brd 导入、记忆蒸馏、校验等
├── memory/               # 分层记忆 L0(实战)/L1(playbook)/L2(原则) + 蒸馏
├── capabilities/         # 能力清单（自知之明）
└── agents/ · assets/
```

## 🚀 安装与使用

> 需要：**JLCEDA 专业版**、**Node.js ≥ 20.5**、**Python ≥ 3.10**，以及一个支持 skill 的 agent（如 Codex）。

1. **放入 agent 的 skills 目录**（例如 `~/.codex/skills/smart-hardware-engineer/`）。
2. **构建 `she-mcp`**：
   ```bash
   cd she-mcp && npm install && npm run build      # 产物 dist/index.js
   ```
3. **构建并导入扩展网关**：取官方 `pro-api-sdk`，用 `jlceda-extension/{extension.json,src/*}` 覆盖后
   `npm install && npm run build` 生成 `*.eext`；在 JLCEDA：**高级 → 扩展管理器 → 导入**，并**启用扩展的“外部交互权限”**。
4. **注册 MCP**（`~/.codex/config.toml`）：
   ```toml
   [mcp_servers.she-jlceda]
   command = "node"
   args = ["/绝对路径/smart-hardware-engineer/she-mcp/dist/index.js"]
   [mcp_servers.she-jlceda.env]
   SHE_GW_URL = "ws://127.0.0.1:8766/she"
   ```
5. **每个 JLCEDA 会话**：顶部菜单 **「SHE 网关 → 启动网关」** 点一次；agent 里 `jlceda_status` 显示 `connected:true` 即通。

> 仓库内附 `安装-she-mcp.command`（macOS 一键构建脚本）可作参考。

## 🧰 工具一览（节选）

- **原语（OPS 驱动自动生成）**：`jlceda_sys_context` / `jlceda_lib_getByLcsc` / `jlceda_sch_placeComponent` / `jlceda_pcb_importChanges` / `jlceda_pcb_createLine` / `jlceda_mfg_gerber` …，以及通用 `jlceda_invoke {path,args,readback?}` 兜底任意 `eda.*`。
- **高层封装（本地计算）**：`jlceda_sch_autoPlace`、`jlceda_pcb_boardOutline`、`jlceda_pcb_arrange`、`jlceda_pcb_viaStitch`、`jlceda_pcb_copperPour`、`jlceda_lib_resolveBom`、`jlceda_mfg_exportAll`、`jlceda_pcb_applyRules`、`jlceda_dmt_open`、`jlceda_menu`。
- **运维**：`jlceda_status`（通道健康）、`jlceda_logs`（读 eda 侧运行情况）、`jlceda_eval`（逃生舱，需开关）。

## ⚠️ 首次接入校准（已在代码里标 `// TODO(verify-live)`）

多数 `eda.*` 为 BETA，签名随版本变。首次接入真实 JLCEDA 时按 `references/20` 的运行时自查校正：
图纸坐标单位/原点（给 `autoPlace` 传 `pageRect`）、铺铜区 API 名（`pcb.copperArea`）、`EPCB_LayerId` 取值、pad/hole 形状数组、`SYS_Message`/`SYS_WebSocket` 字段名等。
**可靠性骨架（多路复用/超时/分道/回读/重连/布局/几何）无需改。**

## 🔒 安全与边界

仅在回环 `127.0.0.1` 通信；写操作前单写者协调、写后回读确认。自动化止于**订单评审**，**绝不自动下单/支付**。
全局配置变更需用户确认。与“嘉立创/立创EDA”无隶属关系，商标归各自所有者。

## 📜 License

[MIT](./LICENSE) © 2026 Tunde Obi
