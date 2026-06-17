# power-ldo · LDO 线性稳压块

## 用途 / 适用场景

把一条已有轨线性降到更低、更**干净**的电压（如 `+5V → +3V3`、`+3V3 → VDDA/+1V8`）。适用：**压差小、电流小（损耗低）**，或需要**低噪声/高 PSRR**（模拟供电、ADC/DAC 基准、PLL、RF 本振、音频）。判据见 `04` §1.2：`P_loss ⪅ 0.5–1W 且无散热顾虑` 用 LDO；压差大/电流大改 buck。常见组合：**DCDC 先降到接近目标，再 LDO 后级清噪声**给敏感模块。

## 拓扑（文字描述 + 关键节点/网络，标注 net class）

`Vin → Cin → LDO（VIN/VOUT/GND/EN[/NR/BYP/ADJ]）→ Vout → Cout → 负载`。内部串联调整管 + 误差放大器把 Vout 钉在基准上；NR/BYP 引脚接小电容滤基准噪声以提升输出噪声/PSRR。

- `Vin`（power）：输入轨；`Vout`（power）：稳压输出，常命名 `+3V3`/`VDDA`。
- `EN`（lf-signal）：使能，做电源时序。
- `NR`/`BYP`（analog，敏感）：噪声旁路/基准旁路脚，低噪声 LDO 专用，接小电容到地，**怕走线噪声**。
- `ADJ`/`FB`（lf-signal）：可调型分压脚（固定输出型无此脚）。
- `GND`（gnd）。

## 关键器件（类别 + 示例代表 + 选型要点；标注示例非最终MPN）

> 以下均为 **示例/待选型**，不是承诺 MPN；最终按 `06-component-selection.md` 在 LCSC/JLC 库确认。

| 类别 | 示例代表（示例/待选型） | 选型要点 |
|------|------------------------|----------|
| 通用 LDO | TBD-LDO-GP（如 AMS1117/SPX3819 类） | 算热（见下）；注意压差(dropout)；AMS1117 dropout 偏高、静态电流大，仅普通场景 |
| 低噪声/高 PSRR LDO | TBD-LDO-LN（如 TLV70xx/LP5907/XC6206 低噪型） | 模拟/ADC/RF 供电选这类；看噪声(µVrms)与 PSRR(dB@频率)、有无 NR 脚 |
| 输入电容 Cin | TBD-CAP-MLCC（耐压≥Vin×1.5） | 紧贴 VIN 脚，稳输入、防自激 |
| 输出电容 Cout | TBD-CAP-MLCC 或钽 | **按手册容值/ESR**：部分老 LDO 需一定 ESR 才稳，纯 MLCC（低 ESR）可能振荡；现代 LDO 多为 MLCC-stable |
| NR/BYP 电容 | TBD-CAP-MLCC（如 1–10nF） | 仅低噪声型；越大噪声越低但启动越慢 |
| ADJ 分压电阻（可调型） | TBD-RES（1%） | 见计算；走线短、靠脚 |

## 关键参数与计算（给公式与经验值）

```
功耗（全部压差变成热）：P_loss = (Vin − Vout) × Iout   (+ Vin×I_quiescent，小电流可略)
结温估算：T_j = T_amb + P_loss × θ_ja
  判据：T_j < T_j_max(常 125/150℃) 且留 ≥20℃ 裕量
  θ_ja 经验：SOT23 ~200–250℃/W，SOT89/SOT223 加铺铜后明显降低，大封装+散热铜更低
压差（dropout）：需 Vin ≥ Vout + Vdropout(@Iout)，否则掉出稳压区
可调输出：Vout = Vref × (1 + R1/R2)        # Vref 见手册
PSRR：输入纹波抑制，dB 越大越好，且随频率下降——高频纹波抑制有限，故 DCDC 后串 LDO 仍需注意高频
```

**热账例**（同 `04` §1.1）：5V→3V3 @ 300mA → `P=(5−3.3)×0.3=0.51W`；SOT23-5 θ_ja≈250℃/W → ΔT≈128℃ → **超标**，必须改 DCDC 或换大封装/铺铜/降流。**LDO 选型必过热账（硬规则 H3）**：先算 P_loss 和 T_j，再定封装。

## 去耦/保护/布局要点

- Cin、Cout **紧贴对应引脚**，缩短环路防自激。
- **ESR 敏感性**：选型时查手册对 Cout 的 ESR/容值稳定区——某些 LDO 用纯 MLCC（ESR 过低）会振荡，需选 MLCC-stable 型号或按手册加 ESR。
- 散热：大压差/大电流时给 LDO 散热焊盘/输出脚铺铜下沉过孔，把 θ_ja 压下来。
- 模拟供电场景：LDO 输出（如 `VDDA`）经磁珠/RC 再到模拟器件，进一步隔数字噪声；NR/BYP 脚电容靠脚、走线短，别让数字网穿过。
- EN 拉定或接 GPIO 做上电时序（模拟先于数字等，见 `04` §1.3）。

## 布线要点（按 net class）

- `power`（Vin/Vout）：短粗、低阻；电容紧贴脚。
- `gnd`：LDO GND 就近接地；模拟 LDO 的地汇到 `AGND`（若分地，单点桥接回 `GND`）。
- `analog`（NR/BYP，及 `VDDA` 输出）：远离开关/时钟/数字翻转，走线短、包地。
- `lf-signal`（EN/ADJ）：ADJ 分压靠脚、走线短防拾噪。

## 常见错误

- **不算热直接上 LDO**：大压差大电流结温爆表（5V→3V3@大电流），打样发烫甚至烧（H3）。
- **当 buck 用**：压差大电流大还用 LDO，效率极低、白白发热。
- **Cout 与手册 ESR 要求不符**：纯 MLCC 配 ESR 敏感型 LDO → 振荡/输出抖。
- **dropout 不够**：Vin 太接近 Vout，掉出稳压区，负载重时输出塌。
- **低噪声场景用普通 LDO**：噪声/PSRR 不够，污染 ADC/RF；该用低噪型并接 NR 电容。
- **NR/BYP 脚走线受扰或漏接**：失去低噪声优势。
- **Cin/Cout 离脚远**：自激振荡。

## 接口网络（该块对外暴露的 net 名，便于在 IR 里拼接）

| net | 方向 | class | 说明 |
|-----|------|-------|------|
| `+5V`/`+3V3`/`VIN_LDO` | in | power | 输入轨（拼到上级 buck/轨输出） |
| `+3V3`/`VDDA`（或目标轨） | out | power（VDDA 偏 analog） | 稳压输出，标准轨名以便下游同名对接 |
| `GND` | in/out | gnd | 系统地（模拟场景可为 `AGND`） |
| `EN`（可选） | in | lf-signal | 使能，做电源时序 |
