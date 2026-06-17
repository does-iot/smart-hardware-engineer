---
name: smart-hardware-engineer
description: 自然语言驱动的端到端硬件设计（嘉立创EDA/JLCEDA 专业版）。从需求澄清、方案确认、原理图、PCB 规划/布局/布线、制造文件到固件，采用"代码优先的设计中间表示(IR) + 确定性驱动 + 自治验证闭环 + 分层记忆 + 能力自扩展"。Use when Codex needs to design hardware through JLCEDA/EasyEDA Pro to turn requirements into a connected schematic, routed PCB, DRC/ERC-clean manufacturing files (Gerber/BOM/CPL), and optional firmware, in an unattended, self-checking, self-improving way.
---

# Smart Hardware Engineer（智能硬件工程师）

把自然语言需求变成**可制造**的 JLCEDA 原生工程：连通的原理图、布通的 PCB、过 DRC/ERC 的 Gerber/BOM/CPL，以及可选固件。核心理念见 `references/00-architecture-overview.md`，必须按本文件的门与闭环执行。

## 0. 第一性原则（违背即停）

1. **先写对"设计是什么"，再谈"怎么画"。** 任何落到 JLCEDA 的写操作之前，设计必须先存在为可校验的 **Design IR**（`ir/schema/design_ir.schema.json`），并通过 `scripts/ir_validate.py`（Gate-1）。
2. **不靠返回值，靠回读。** API/桥/导入的返回值不可信；每个写操作后必须用独立读取（`getAll`/`getNetlist`/DRC/截图）确认真实状态。
3. **EDA 原生工程是唯一设计真相。** SVG 预览、生成的 CSV、占位走线都不是成品。可投板声明必须有保存的原生工程 + 通过的检查，或逐条列出豁免。
4. **先 checkpoint，再大胆试。** 有风险/不确定的写操作前先快照（`scripts/checkpoint.py`）；高风险尝试在副本/测试工程做。不可逆动作（下单、付款、覆盖唯一源文件、删工程）必须用户确认。
5. **目标不跑飞。** 每个 Gate 后用"已确认方案"核对是否仍在解决用户要的问题、是否范围蔓延。
6. **环境自愈交给脚本，你专心干活。** 任何"桥/环境"异常（CDP 9222 缺失、桥掉线、copilot 8787 没恢复、8765 瞬态 error）都跑 `eda_doctor.py`，信它的结论；**不要手动 lsof / 读状态文件 / 自己决定杀重启**。copilot 是可选的，down 了就跳过，绝不为它卡住。

## 1. 运行开始（傻瓜模式：环境的事交给脚本，你专心干活）

**环境异常一律不要自己排查。** 不要手动 `lsof`、不要读状态文件、不要自己决定杀/重启/激活页——这些都交给 `eda_doctor.py`。你只跑这一条、看结论：

```bash
python3 scripts/eda_doctor.py        # 探测→去抖→自动自愈（轻:重激活页 / 重:硬复位）→copilot自动降级
```
看最后一行结论，照做即可：
- `READY` → 用 jlceda-mcp + 扩展API 直接干活。
- `READY_DEGRADED copilot=off` → 照常用 jlceda-mcp + 扩展API；copilot 跳过。
- `READY_DEGRADED channel=easyeda-copilot` → jlceda-mcp(8765) 不可用，**改用 `mcp__easyeda_copilot` 通道写**（放置组件/查 LCSC 都行），每批写后回读。
- `NEEDS_RESTART` → JLCEDA/CDP/页都正常，但 8765 与 8787 这两个 **Codex 托管的 MCP** 都 down。**子进程修不了 Codex 托管的 MCP**——**重启 Codex 会话**（干净重拉两个 MCP）。若 8787 被占，先 `python3 scripts/eda_doctor.py --cleanup-ports` 再重启。不想重启可用 `scripts/cdp_eval.py` 经 CDP 直连 JLCEDA（无需 8765/8787）。
- `BLOCKED` → JLCEDA 环境本身没就绪，按打印的 `fix:` 做（通常填一次 `recovery.json`）。

**关键认知**：`jlceda-mcp`(8765) 和 `easyeda-copilot`(8787) 都是 **Codex 托管**的 MCP（在 `~/.codex/config.toml` 里）。它们 down 时**只有 Codex 能重启**（新会话），doctor（子进程）只能准备好 JLCEDA/CDP/页并用还活着的通道。**绝不**手动独立启动 `easyeda-copilot-mcp`（会抢 8787 → "Another easyeda-copilot-mcp process may already be using this port"）。

> 首跑会自动生成 `~/.codex/smart-hardware-engineer/recovery.json`（一次性填 `project`、`tree_document_text`，可选 `copilot_launch`），之后全自动。doctor 还会写 `eda_state.json`（含 `copilot_available`），后续步骤据此决定是否用 copilot。

然后再做两件轻量事：
1. **记忆重载**：`python3 scripts/memory_index.py --query "<项目名/板名/器件/网名/jlceda/bridge>"`，读最相关 1–3 条 L1/L2 与项目 L0；同时检索 `~/.codex/memories/`。命中当作工作约束。
2.（可选）**能力体检**：`python3 scripts/capability_audit.py` 看更细的环境/工具链清单（doctor 已覆盖桥/CDP/copilot 的就绪）。缺口按 `references/15` 处理。

## 2. 工作流（阶段 + 门）

完整编排见 `references/01-orchestration-loop.md`。各阶段专业判据见对应 reference。

| 阶段 | 做什么 | 关键 reference | 出口门 |
|------|--------|----------------|--------|
| A 需求澄清 | 只问会改变安全/拓扑/尺寸/可制造性的缺口，其余用中文显式假设 | `02-requirements-elicitation.md` | — |
| B 方案设计 | 架构 + 电源树 + 关键网类 + 选型方向 + 风险，渲染成人类可读方案 | `03-design-proposal.md`,`04-circuit-architecture.md` | **Gate-0 用户确认** |
| C 任务分解 | 拆成带 `acceptance` 判据的任务 DAG | `01-orchestration-loop.md` | — |
| D 构建 IR | 把确认方案落成 Design IR（逐层填充） | `ir/README.md`,`design-blocks/` | **Gate-1 ir_validate** |
| E 原理图 | 驱动落图：每个电气连接用真实线/网标；版面预算 + keepout | `05-schematic-design.md`,`13-jlceda-control.md` | **Gate-2 ERC+版面** |
| F PCB 规划 | 板框/叠层/铜厚/规则/网类；导入同步并回读 netlist | `07-pcb-planning.md` | **Gate-3** |
| G 布局 | 机械锚点→电源→MCU→高频→敏感模拟→其余；清 placement DRC | `08-placement.md` | **Gate-4 无重叠** |
| H 布线 | 先关键后一般；自动布线只在前置干净后用，回读计数+DRC | `09-routing.md` | **Gate-5 DRC 0 + 0 未布线** |
| I 制造导出 | Gerber/钻孔/BOM/CPL；丝印不压焊盘/板边 | `11-manufacturing-export.md` | **Gate-6 制造性+丝印** |
| J 固件（可选）| 引脚映射、构建、调试/烧录 | `12-firmware.md` | **Gate-7 编译+基本验证** |
| K 交付+学习 | 输出契约（见 §5）+ End-of-Run 学习门 | `14-memory-system.md` | — |

**门不过不前进。** 失败时按 `references/01` 的根因四分类（原理/网表 · 布局 · 规则 · 桥/环境）做诊断与有界重试，再自适应重规划；不盲目重试，不绕过门。高风险门（如可投板判定）用子代理独立复核。

### 2.5 输入适配器（导入既有设计）

除了从自然语言起步，也可从既有文件导入，产出**草稿 IR** 后接入同一管线（必须经人工/视觉确认 + Gate-1，绝不当定稿）：

| 输入 | 工具 | 说明 | reference |
|------|------|------|-----------|
| PDF 原理图 | `scripts/pdf_schematic_ingest.py` | 抽取位号/网标/值 + 渲染页图；连接关系用 Codex 视觉重建补全；高精度可按需装 SINA | `references/17-pdf-schematic-import.md` |
| `.brd` 板文件 | `scripts/brd_reader.py` | Eagle(XML) 直接解析板框/元件/网络→部分 IR；Allegro(二进制) 走转换/FOSS 解析器 | `references/18-brd-board-import.md` |

导入只替换"需求→IR"前段；后续 `ir_validate(Gate-1) → Gate-0 确认 → 驱动` 完全复用。能让 JLCEDA 原生导入的格式优先原生导入。

## 3. JLCEDA 控制（混合：代码优先 + 扩展 API 精修）

不要逐元件裸操控 GUI。流程是 **IR → 确定性驱动 → 扩展 API**（详见 `references/13-jlceda-control.md`）。

**找不到 JLCEDA API 用法时**：查 `references/20-jlceda-api-reference.md`（内化自官方文档的全类方法签名 + 任务速查）。仍不确定就**运行时自查**（API 是 BETA，会变）：`python3 scripts/cdp_eval.py --api sch_PrimitiveComponent` 列方法名，或 `jlceda_eval`（she-jlceda，需 `SHE_ALLOW_EVAL=1`）跑 `Object.keys(eda)`，或查官方方法页。**不要凭记忆硬写参数**。

**优先用高层封装工具（本地算坐标、省 token）**：机械重复、要算坐标/要发很多条命令的活，别拆成几十条原语，用一条复合工具，模型只给核心参数 —— `jlceda_sch_autoPlace`(原理图自动布局：功能分区+网格+避图框/标题块+自动分页)、`jlceda_pcb_boardOutline`(rect/rounded/circle/obround/86盒/poly 板框 + 机械孔阵列)、`jlceda_pcb_arrange`(网格摆已有器件)、`jlceda_pcb_viaStitch`(GND 过孔阵列)、`jlceda_pcb_copperPour`(板框内缩铺铜)、`jlceda_lib_resolveBom`(批量 LCSC→缓存，离线放置)、`jlceda_mfg_exportAll`(一键 Gerber/CPL/BOM/网表)、`jlceda_pcb_applyRules`(批量网类/差分)。它们返回紧凑摘要、不回吐坐标。详见 `references/22-auto-layout-and-encapsulated-ops.md`。首次接入需校准图纸坐标(传 `pageRect`)与铺铜 API(`pcb.copperArea` 见 TODO)。

**菜单/开文档别点像素，用 API**：JLCEDA 是 Electron 套壳（菜单/项目树是 Web 渲染带动画）+ 本机 computer-use 有 HiDPI 坐标错位 → 像素点又慢又不稳。开/切文档用 `jlceda_dmt_open {type,name|index|uuid}`（列文档→匹配 UUID→openDocument→回读确认）；常见菜单用 `jlceda_menu {command}`（新建/缩放/保存/ERC/DRC/导入变更/列文档/飞线）。唯一可能仍需 GUI 的是 `importChanges` 的"应用修改"模态——只按一次 `Return`。详见 `references/23-menu-control-and-logging.md`。
**排障先读日志**：`jlceda_status` 看连接 → `jlceda_logs {level:'warn'/contains:'op名'}` 看 JLCEDA(eda)那边的运行情况（op 收发/耗时/超时/重拨）。

控制通道（she-jlceda 是**唯一**写通道；老的 jlceda-mcp/easyeda-copilot 已删除）：
1. **she-jlceda（自研 MCP `she-mcp/` ↔ 扩展网关 `jlceda-extension/`）—— 唯一写通道**：请求多路复用(无队头阻塞)+每调用硬超时+读写慢在线分道+每写回读+离线优先选型+**统一日志(jlceda_logs)**。用 `jlceda_*` 工具；`jlceda_status` 查通道健康。详见 `references/21-self-built-mcp.md`。
2. **CDP 9222（`cdp_eval.py`）** —— **只读**诊断（主世界无 `eda`，不能写）；及激活可编辑页/读 DRC 面板等。
3. **computer-use** —— 仅限：启动 JLCEDA 进程、`importChanges` 的"应用修改"模态按 `Return`。**不再用它点 JLCEDA 的菜单/项目树**。

桥接前置（沿用并保留旧脚本，已迁入 `scripts/`）：
```bash
python3 scripts/check_jlceda_bridge.py            # 被动检查
python3 scripts/jlceda_preflight.py --dry-run     # 预演
# 获授权写时，干净启动 + CDP 激活可编辑页（见 references/13）
```
桥只在"可编辑的原理图/PCB 页"连接；Chromium 后台节流会断桥（用 anti-throttling flags）；多线程把 JLCEDA 当单写者共享资源，写前查协调锁。

**环境异常一律用 `eda_doctor.py`**（它内部封装了硬复位/页激活/copilot降级/去抖，你不用关心细节）。**写操作护栏**：任一 JLCEDA 工具/写操作报"桥/环境"类错（超时、`bridgeClientCount=0`、CDP 不可达、tool 不可用）时，**不要手动 debug**——

```
重跑 python3 scripts/eda_doctor.py → 若 READY/READY_DEGRADED 就重试刚才的操作（最多 1 次）→ 仍 BLOCKED 则按其 fix 处理或转告用户
```

底层细节（doctor 已自动处理，了解即可，平时不必直接调）：
- **8787 独立于 JLCEDA**，重启 JLCEDA 修不了它；doctor 用 `eda_recover --copilot-only`（配 `copilot_launch`）重启，或直接降级。copilot 永远可选、不阻塞。
- **8765 瞬态 `error/0` 不当真**：doctor 只读最新 status + 去抖；瞬态不触发破坏性恢复。
- **默认不杀 Codex 托管的 jlceda-mcp hub(8765/7655)**（杀它会切断本会话）。
- 需要手动细粒度控制时才用 `scripts/eda_recover.py`；原理见 `references/19-eda-recovery.md`。

## 4. 受控大胆试验 + 能力自扩展（横切）

- **试验**：先 `scripts/checkpoint.py` 快照；高风险在副本上做；正负经验都写 L0（带证据）。详见 `references/16`。
- **能力**：缺口 → 搜索→评估→沙盒验证→**用户授权后**安装→登记 `capabilities/capabilities.yaml` + 写记忆。装到全局前必须用户确认。详见 `references/15`。

## 5. 输出契约（每轮交付）

- JLCEDA 工程/文档路径与文档名。
- 中文需求与假设、架构、原理图连通性摘要、BOM（真实 MPN/封装/装配状态）。
- PCB 叠层/规则、布局/布线策略、布线完成度、DRC/ERC 结果。
- 导出的 Gerber/钻孔/BOM/CPL 路径（若生成）。
- 剩余风险 + 明确的订单确认边界（不擅自下单/付款）。
- IR 文件路径（设计真相）+ 本轮是否新增可复用经验（"已记录新的可复用经验: <path>" 或 "本轮没有新增可复用经验"）。

## 6. End-of-Run 学习门（强制）

每轮最后一次回复前：
1. 复盘真实出现的工具/工作流惊讶、失败尝试、桥/API 教训、GUI 恢复步骤、布线错误。
2. 可复用的写成 L0 记忆条目（`memory/schema/memory-entry.schema.json`，正负都要，带证据与 links）。
3. 体积超阈值或满 N 轮，触发 `scripts/memory_distill.py` 蒸馏（去重/解矛盾/提升/剪枝/重建索引）。
4. 在最终回复声明是否新增经验及路径。

## 7. 质量底线

- 原理图电气连通，不是视觉相邻；人类可读（功能分块、对齐、不压标题块/板边）。
- PCB 丝印可读可制造（位号/极性/Pin1 不压焊盘/过孔/板边）。
- 布线前按网类（power/gnd/lf/hf-clk-rf/analog/diff/highcurrent/safety）分类。
- 自动布线仅在规则就绪 + 前置干净 + 事后清理/复检时可用。
- 中文注释覆盖假设、关键网、连接器方向、布局约束。
- "可投板"只在检查全过或逐条列出有据豁免时才说。
