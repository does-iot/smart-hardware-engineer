# 记忆索引（运行前快速重载）

> 由 `memory_distill.py --rebuild-index` 维护；手改后请保持与文件一致。

## L2 原则（必读）
- P1 不靠返回值靠回读 · P2 先写对IR再画 · P3 整体对象边界检查 · P4 先checkpoint再大胆试
- P5 根因优先于重试 · P6 干净初始条件 · P7 正负都入库定期蒸馏 · P8 EDA原生工程是真相
  → `L2-principles/principles.md`

## L1 Playbook（按领域）
| 领域 | 文件 | 关键词 |
|------|------|--------|
| 扩展API形状/速查 | `L1-playbooks/jlceda-control.md` + `../references/20-jlceda-api-reference.md` | lib_Device.search, sch/pcb create, importChanges, createPolygon, getGerberFile, api_search, cdp_eval --api |
| 通道/环境(she-jlceda) | `L1-playbooks/bridge.md` + `../references/21-self-built-mcp.md` | she-jlceda, jlceda_status, 队头阻塞, 多路复用, sys_websocket客户端, 离线选型缓存(getByLcsc), CDP只读, anti-throttle, 启动网关 |
| 原理图放置/版面/连通 | `L1-playbooks/schematic.md` | 边界驱动, 标题块keepout, 禁改库引脚, NC网桩 |
| PCB导入/布线/DRC/丝印 | `L1-playbooks/pcb.md` | importChanges模态, 修补焊盘net, 原生板框, 机械孔, 自动布线回读 |
| 制造导出/打包 | `L1-playbooks/export.md` | 最短导出调用, UTF-8打包, 丝印logo |
| 技能自身工程化 | `L1-playbooks/skill-authoring.md` | SKILL.md frontmatter 含": "会静默跳过技能, 改完先解析校验再同步 |

## L0 情景（示例）
- `L0-episodic/EXAMPLE-20260615-bridge-throttle.json` —— 节流断桥（已提升为 L1-bridge-anti-throttle）

## 检索建议
运行前按当前任务关键词检索：项目名、板名、器件 MPN、网名、`jlceda`、`bridge`、`drc`、`autoroute`、`gerber`。命中后读最相关 1–3 条当作工作约束。
