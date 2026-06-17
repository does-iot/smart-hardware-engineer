# 06 · 器件选型与采购

选型的目标不是"找到一个能用的零件"，而是"找到一个**能买、能贴、有据可查、风险可控**的零件，并把它固化进 `IR.components[]`"。优先用嘉立创/LCSC 有贴片支持的元件（JLCPCB 一站式）。库搜索/回读的控制层细节见 `13-jlceda-control.md`。

---

## 1. 每个最终器件必须记录的字段（硬规则）

任何写入 `IR.components[]` 的"最终"器件，下列字段缺一不可：

| 字段 | 说明 | 不可缺省的理由 |
|------|------|----------------|
| `refdes` | 位号（U1/R3/C7…） | 与原理图/PCB 对齐的唯一键 |
| `value` | 标称值/型号语义（如 `100nF/16V/X7R`） | BOM 可读、可替换判断 |
| `mpn` | 厂商料号 Manufacturer Part Number | 唯一确定物理器件 |
| `manufacturer` | 厂商 | 同 MPN 不同厂仍需区分 |
| `lcsc` / `jlc` | LCSC 编号（Cxxxxx）/ JLC 库号 | 决定能否一站式贴片 |
| `package` | 封装/footprint + **pin-1 方向** | 决定可制造性与极性 |
| `assembly` | `basic` / `extended` / `hand-only` | 决定贴片费用与可行性 |
| `stock` | 库存数 + 抓取日期 | 缺货=无法量产 |
| `subst_risk` | 替代风险 `low/med/high` | 触发是否需备选 |
| `datasheet` | datasheet 链接 + 关键页证据 | 选型依据可回溯 |

> **永不编造最终 MPN。** 概念阶段允许占位，但必须明确标记 `placeholder: true` 且 `mpn` 写成 `TBD-<功能描述>`（如 `TBD-LDO-3V3-500mA`）。占位器件不得进入 Gate-2 之后的 BOM 冻结。校验脚本应拒绝任何 `placeholder:true` 且阶段≥下单的 BOM。

---

## 2. Basic vs Extended：成本与贴片判据

JLCPCB 贴片把元件分 **basic（基础库）** 与 **extended（扩展库）**：

| 维度 | basic 基础库 | extended 扩展库 |
|------|-------------|-----------------|
| 上料费/换料费 | 免/低 | 每种额外收费 |
| 适合 | 常用阻容、常见 LDO/MOS/逻辑 | 特定芯片、特殊封装 |
| 选择倾向 | **能用 basic 就用 basic** | 仅功能必须时用 extended |

**软启发：**
- 阻容、二极管、通用 MOS、常见接口件优先在 basic 里选；这类"凑数"器件用 extended 会无谓增加上料费。
- 核心芯片（MCU/PMIC/传感器/RF）按功能选，basic 里没有就接受 extended，但**同一 BOM 控制 extended 品类数量**以压成本。
- 数值类（电阻/电容）尽量收敛到**少数几个标准值与封装**，提高 basic 命中率、降低上料种类。

---

## 3. 封装选择：手焊 vs JLC 贴片

| 场景 | 封装倾向 |
|------|----------|
| JLC 贴片（默认量产路径） | 0402/0603 阻容可接受；芯片选**带贴片支持**的封装；细间距 QFN/BGA 需确认 JLC 能贴该件 |
| 手焊打样 | 阻容 ≥0603（0805 更友好）；芯片尽量 SOIC/TSSOP/SOT；避开 QFN/BGA/0201 |
| 大电流/功率 | 选带散热焊盘封装，并在 IR 标注铜箔/过阵列需求（交 PCB 规划） |

封装记录必须含 **pin-1 标识方向**，否则极性器件（IC/二极管/电解电容/连接器）易反贴。

---

## 4. 生命周期 / 库存风险与替代

- **库存即风险**：抓取 `stock` 与日期；低库存/单一来源标 `subst_risk: high`，必须给 1–2 个 pin-compatible 备选写进 `alternatives[]`。
- **生命周期**：优先 active 料；NRND/EOL 料只在无替代时用并显式记风险。
- **替代等价性**：备选必须封装/引脚/电气兼容；仅"功能相似"不算备选，要在 datasheet 证据里写明等价依据。
- 关键器件做"双源"思维：至少能在 LCSC 与厂商两处确认可得。

---

## 5. 库搜索教训（控制层，详见 `13`）

- `eda.lib_Device.search(keyword)` **只传关键词最稳**；传 `None`/空占位会报 `[object Object]`。
- **别只信库里器件的名字**。像 `SH1.0X3`（名义 3 pin）这类连接器，必须**回读封装实际引脚数**确认，名字与真实引脚不符是常见坑。
- `sch_PrimitiveComponent.create` 尽量传**完整库搜索项**并回读修补 `supplierId`/`addIntoBom`/`addIntoPcb`，否则 BOM/供应商属性会丢——这直接影响本文的 `lcsc/jlc/assembly` 能否落到工程。
- 选型确认 = 在库里搜到 + 回读引脚/封装/供应商属性一致 + 库存/价格抓取，三者齐备才算"已选定"。

---

## 6. 映射到 IR.components[]

每个器件一条记录，字段与第 1 节对齐，外加：

| IR 字段 | 内容 |
|---------|------|
| `net_pins` | 该器件各引脚连到的网（与 `IR.nets` 对齐） |
| `class` | 器件类（passive/ic/connector/power/rf/sensor…） |
| `alternatives[]` | 备选 MPN + LCSC（第 4 节） |
| `placeholder` | 概念占位标记（第 1 节） |
| `evidence` | datasheet 链接 + 关键参数页码 |

选型阶段的产物是"BOM 草案 → 冻结 BOM"，冻结发生在 Gate-2 通过且全部 `placeholder:false` 之后。

---

## BOM 完整性检查清单

- [ ] 每个 `refdes` 唯一，且与原理图器件一一对应（无多无漏）。
- [ ] 每条记录字段齐全（第 1 节十项），无 `placeholder:true` 残留。
- [ ] 所有最终 `mpn` 真实存在，未编造；`lcsc/jlc` 可查。
- [ ] 极性/有方向器件标了 pin-1 方向。
- [ ] basic/extended 状态已确认，extended 品类数已评估成本。
- [ ] 封装与制造路径匹配（JLC 贴片 / 手焊）。
- [ ] 高风险件有 `alternatives[]` 备选。
- [ ] 库存与日期已抓取；缺货件已处理或标风险。
- [ ] 连接器等"名字可疑"件已回读真实引脚数验证。
- [ ] datasheet 证据链接齐全、可回溯。

---

## 常见错误

| 错误 | 后果 | 正确做法 |
|------|------|----------|
| 编造一个"看起来对"的 MPN | 下单买到错件/买不到 | 永不编造；占位显式 `placeholder` 并禁止冻结 |
| 全用 extended 库凑阻容 | 上料费暴涨 | 凑数件优先 basic，收敛标准值 |
| 信库里器件名（如 SH1.0X3）不回读引脚 | 引脚数错、贴反 | 回读封装真实引脚/pin-1 |
| `create` 只传最小 `{uuid}` | BOM/供应商/lcsc 属性丢失 | 传完整库项并回读修补 |
| 不记库存/生命周期 | 量产时缺货/EOL | 抓 stock+日期，NRND 记风险 |
| 备选只"功能相似" | 替换后不兼容 | 备选须封装/引脚/电气等价并写依据 |
| 手焊打样选 QFN/0201 | 焊不上、良率低 | 打样选 SOIC/TSSOP/≥0603 |
| 极性件不标 pin-1 | 反贴炸件 | 封装必含 pin-1 方向 |
