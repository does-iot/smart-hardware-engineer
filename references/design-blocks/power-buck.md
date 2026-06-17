# power-buck · DC-DC 降压（buck）电源块

## 用途 / 适用场景

把较高输入电压高效降到目标轨（如 12V/9V/5V → 5V/3V3/1V8），**电流较大或压差较大、效率与发热是关键**时用（判据见 `04-circuit-architecture.md` §1.2：`P_loss = ΔV×I` 偏大、续航敏感就上 buck）。典型：5V/12V 输入给 1–3A 数字负载、电池供电省电、多轨系统的第一级降压。低噪声敏感供电（ADC 基准/RF/PLL）后面再串 LDO 清噪（`power-ldo.md`）。

## 拓扑（文字描述 + 关键节点/网络，标注 net class）

核心回路：`VIN → 输入电容 Cin → buck IC（内含/外置高低边开关）→ SW 节点 → 电感 L → Vout → 输出电容 Cout → 负载`，续流由同步 MOS 或外置肖特基完成；反馈 `FB` 经分压取样 `Vout` 闭环。

- `VIN`（power）：输入母线，Cin 紧贴 IC 的 VIN/PGND 脚。
- `SW`（power，**高 dv/dt 噪声源**）：IC 开关脚 ↔ L ↔（非同步时）续流二极管，是整块最脏的节点。
- `Vout`（power）：稳压输出，常命名为 `+3V3`/`+5V` 等标准轨名以便拼接。
- `FB`（lf-signal，敏感）：反馈分压中点，高阻、怕噪声，远离 SW。
- `EN`（lf-signal）：使能；`BST`（power）：自举电容到 SW；`PGND`/`GND`（gnd）：功率地与信号地。

## 关键器件（类别 + 示例代表 + 选型要点；标注示例非最终MPN）

> 以下均为 **示例/待选型**，不是承诺 MPN；最终按 `06-component-selection.md` 在 LCSC/JLC 库确认。

| 类别 | 示例代表（示例/待选型） | 选型要点 |
|------|------------------------|----------|
| 同步 buck IC | TBD-BUCK-SYNC（如 MP2315/SY8205 类，3–5A 内置 MOS） | Vin 范围覆盖最高输入；Iout ≥ 负载峰值×1.3；开关频率（高=电感小但损耗/EMI 高）；JLC basic 命中优先 |
| 非同步 buck IC | TBD-BUCK-ASYNC（如 MP1584/LM2596 类） | 需外置续流肖特基；成本低但效率略差、二极管发热 |
| 功率电感 | TBD-IND-power（屏蔽功率电感） | 感值见计算；**Isat ≥ 峰值电流×1.2**、Irms ≥ Iout、低 DCR；选屏蔽型降 EMI |
| 输入电容 Cin | TBD-CAP-MLCC（X7R/X5R，耐压≥Vin×1.5） | 紧贴 IC；陶瓷为主，纹波大时叠电解/钽 bulk |
| 输出电容 Cout | TBD-CAP-MLCC | 满足纹波与瞬态；注意直流偏压降容；看 IC 手册对 ESR/容值的稳定性要求 |
| 续流肖特基（仅非同步） | TBD-SCHOTTKY（Vr≥Vin×1.3，If≥Iout） | 低 Vf、电流余量；同步 buck 不需要 |
| 反馈分压电阻 | TBD-RES（1% 薄膜） | 见 FB 计算；高阻配小电容做前馈/相位补偿 |
| 自举/补偿件 | TBD-CAP/RC | BST 自举电容按手册（常 100nF）；外补偿型按环路设计 |

## 关键参数与计算（给公式与经验值）

```
输出电压（FB 分压）：Vout = Vfb × (1 + Rtop/Rbot)        # Vfb 见 IC 手册(常 0.6/0.8/1.0V)
电感纹波电流：ΔIL = (Vout × (Vin − Vout)) / (Vin × fsw × L)
  经验：取 ΔIL ≈ (0.2–0.4) × Iout，反推 L
电感峰值电流：IL_peak = Iout + ΔIL/2   → 选 Isat ≥ IL_peak×1.2
输出纹波（电容主导）：Vripple ≈ ΔIL / (8 × fsw × Cout) + ΔIL × ESR
输入电容 RMS 电流：Icin_rms ≈ Iout × √(D×(1−D))，D = Vout/Vin   # 选耐纹波的电容
效率与热：Ploss = Pin − Pout = Pout×(1/η − 1)；η 典型 85–95%
  结温：T_j = T_amb + Ploss × θ_ja，判据 T_j < T_j_max 留 ≥20℃ 裕量
```

经验值：fsw 越高电感越小但开关损耗/EMI 越高，常用 500kHz–2MHz；ΔIL 取 30%×Iout 是电感大小/纹波的平衡点；Cout 同时满足纹波和负载瞬态（突加载时电压凹陷靠 Cout 顶住）。

## 去耦/保护/布局要点

- **Cin 必须紧贴 IC 的 VIN/PGND 脚**（环路最小），这是 buck 布局第一要务——输入回路（Cin→IC→PGND）面积越小，SW 噪声/辐射越低。
- **SW 是高 dv/dt 噪声源**：SW 铜面**做小**（够过电流即可，不要大铺铜当散热而扩大辐射天线）；不在 SW 下/旁走敏感信号。
- 续流回路（非同步：IC→二极管→Cin）也要小环路、紧凑。
- 入口保护按 `04` §2：反接（P-MOS/肖特基）+ TVS + 必要 π 滤波，放在 VIN 之前。
- 大负载瞬态/电机/无线场景在 Vout 加 bulk 储能电容。
- 散热：大功率 IC 的散热焊盘下铺铜 + 过孔阵列下沉到内层/底层地。

## 布线要点（按 net class）

- `power`（VIN/SW/Vout）：加宽承流；功率环路最小；SW 短而小面。
- `gnd`：PGND 与信号地在 IC 下/单点汇合，功率地回流不穿信号地；散热焊盘多过孔接地。
- `lf-signal`（FB/EN）：FB 走线短、远离 SW 和电感磁场，分压电阻靠 IC；EN 可拉定或接控制 GPIO。
- 电感下方/SW 周边铺地或留净空，避免磁场耦合到邻近信号。

## 常见错误

- **Cin 离 IC 太远**：输入环路大，SW 噪声/EMI 飙升，纹波恶化（头号错误）。
- **SW 节点大铺铜**：当散热铺一大片，结果成了辐射天线，EMI 超标。
- **电感 Isat 不够**：峰值电流饱和电感，感值塌陷、电流失控、发热甚至烧。
- **反馈分压算错/FB 受扰**：Vout 偏、纹波耦合进 FB 导致环路抖。
- **不算热/效率**：大压差大电流估错，IC/电感过热。
- **同步/非同步选错**：非同步漏了续流二极管，或同步还外挂二极管。
- **Cout 选不当**：容值/ESR 不满足手册稳定区，环路不稳或瞬态凹陷大。

## 接口网络（该块对外暴露的 net 名，便于在 IR 里拼接）

| net | 方向 | class | 说明 |
|-----|------|-------|------|
| `VIN` | in | power | 输入母线（拼到上级电源/保护块输出） |
| `GND` | in/out | gnd | 系统地 |
| `+3V3`（或目标轨名） | out | power | 稳压输出，按标准轨名命名以便下游块同名对接 |
| `EN`（可选） | in | lf-signal | 使能，拉定或接 MCU GPIO 做电源时序 |
| `PG`（可选） | out | lf-signal | power-good，接 MCU 复位/时序链 |
