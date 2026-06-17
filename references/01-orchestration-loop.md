# 01 · 自治执行闭环

无人值守地推进设计，同时保证不跑飞。核心是 **plan → act → verify → reflect → replan** 的循环，配合阶段门。

## 1. 计划：带验证判据的任务 DAG

确认方案（Gate-0）后，把工作拆成有依赖关系的任务。**每个任务必须自带 `acceptance`**（验证方法 + 通过判据），否则不允许标记完成。

```yaml
- id: route-power
  goal: "完成所有 power/gnd 网布线，宽度≥规则，0 未布线"
  depends_on: [placement-clean, rules-set]
  acceptance:
    method: "pcb_Drc.check + 统计 power/gnd 未布线数 + 回读 pcb_PrimitiveLine 计数"
    pass_if: "power/gnd 未布线=0 且无新增间距错误"
  on_fail: replan
  risk: medium          # low/medium/high → 决定是否先 checkpoint、是否子代理复核
  reversible: true      # false 的任务（下单/付款/删工程）必须用户确认
```

任务状态用 Codex 的 Task 工具维护，便于可视化进度。典型 DAG 见各阶段（`02`–`12`）。

## 2. 执行：每步都"先读后写、写后回读"

1. **先读现状**：进入任一写步骤前，读相关对象（`eda_context`、`getAll`/`getAllPrimitiveId`、`getNetlist`、DRC），确认上下文正确（项目/页/板对得上）。
2. **小步写**：批量操作分小批；每个写操作记录 op-log（op-id、输入、回读结果、判定）。
3. **写后回读**：用独立读取确认真实结果，不信返回值。
4. **幂等**：对象以稳定 `refdes`/`net name` 标识，存在则核对/修补，不存在则创建；重跑不产生重复。

## 3. 验证门（Gate）

阶段之间设硬门，不过门不得前进。完整判据见 `10-verification-gates.md`。概览：

| 门 | 内容 | 主要手段 |
|----|------|----------|
| Gate-0 | 方案确认 | **用户**（唯一强制人确认门） |
| Gate-1 | IR 校验 | `ir_validate.py` 全过或豁免有理由 |
| Gate-2 | 原理图 | ERC + 连通性回读 + 版面截图复核 |
| Gate-3 | PCB 规划 | 板框/叠层/规则/网类齐备 + 导入同步干净 |
| Gate-4 | 布局 | placement DRC 无重叠 + keepout 清 |
| Gate-5 | 布线 | DRC 0 错 + 0 未布线（或有据豁免） |
| Gate-6 | 制造 | Gerber/BOM/CPL 一致 + 丝印不压焊盘/板边 |
| Gate-7 | 固件（可选）| 编译通过 + 基本调试/烧录 |

**验证手段要可靠且多样**：API 回读、DRC/ERC、文件一致性、GUI 截图、关键网"测试线"探针后清理。高风险门（可投板判定、订单评审）用**子代理**做独立复核（Codex 的 Task/Agent）。

## 4. 反思 + 自适应重规划（不跑飞）

门失败时执行**根因诊断**，不是盲目重试：

### 4.1 根因四分类

| 类别 | 典型症状 | 先查 |
|------|----------|------|
| 原理/网表 | autoroute 没连上、PCB 焊盘 net 为空、连接器引脚数不符 | `schematic_read`/`getNetlist` 回读，修 IR 再重放 |
| 布局 | placement DRC 焊盘间距=0、压标题块/板边 | 回到布局，移整组对象（不动子引脚） |
| 规则 | 线太细、间距违规批量出现 | 网类/规则未就绪，先设规则 |
| 桥/环境 | 工具调用超时、`bridgeClientCount=0`、写到错工程 | preflight + `eda_context` 核对，见 `13` |

> 经验（来自旧 skill）：**autoroute 没连上，先怀疑原理图/网表/布局正确性，而不是怪布线器。**

### 4.2 有界重试 + 升级

- 同一策略最多重试 N 次（建议 2）；超过则换策略或缩小步长（如自动布线失败 → 先手布关键网 → 再局部自动）。
- **目标守卫**：每个 Gate 后用确认方案核对——是否还在解决用户要的？是否范围蔓延？偏离则回方案，必要时回用户。
- **升级**：连续受阻、或触及不可逆/有风险动作（下单、付款、删工程、覆盖唯一源文件），停下请示用户。

## 5. 与横切系统的接口

- 进入任一 `risk: high` 或 `reversible: false` 步骤前：`checkpoint.py` 快照（见 `16`）。
- 任一步发现能力缺口：转 `15` 的填补协议（用户授权后才装全局）。
- 任一步出现可复用教训：当场记 L0（运行结束统一蒸馏，见 `14`）。

## 6. 最小闭环（先打通再加专业度）

建议 Codex 首次落地时，用最简单需求（LED 闪烁板，示例 IR 在 `../ir/examples/`）跑通：
`需求 → IR → ir_validate → 驱动 → 原理图(Gate-2) → PCB(Gate-3) → 布局(Gate-4) → 布线(Gate-5) → DRC → 导出(Gate-6)`。
闭环成立后，再逐块充实 `design-blocks/` 与各阶段判据。
