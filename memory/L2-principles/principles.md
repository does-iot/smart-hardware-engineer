# L2 Principles · 元策略（最高阶经验）

> 跨领域、跨项目反复验证的原则。改动需谨慎（先快照），它们是其它经验的"宪法"。

## P1 · 不靠返回值，靠回读
API/桥/导入的返回值不可信。每个写操作后用独立读取（`getAll`/`getNetlist`/DRC/截图/文件存在性）确认真实状态。来源：autoRouting 返回 {} 没连、importChanges 返回 true 还有模态、status JSON 过期。
domain: general, jlceda-control · confidence 0.95

## P2 · 先把"设计是什么"写对，再谈"怎么画"
设计先存在为可校验的 IR，画图前离线 ERC。错了改 IR 重放，而不是在 GUI 里裸改。
domain: general · confidence 0.9

## P3 · 整体对象边界检查
库符号/封装是一个整体对象，含引脚名/位号/网标/注释。放置/移动按整体对象与可用区/keepout 比对；绝不单独移子引脚来"挤版面"（会破坏连通性）。
domain: schematic, placement · confidence 0.9

## P4 · 先 checkpoint，再大胆试；不可逆即降级确认
高风险/不确定写操作前快照；沙盒优先；只在可回滚前提下"大胆"。不可逆动作（下单/付款/删工程/覆盖唯一源/装全局）一律需用户确认。
domain: general, capability · confidence 0.9

## P5 · 根因优先于重试
门失败先做根因四分类（原理/网表 · 布局 · 规则 · 桥/环境），再有界重试或换策略。典型：autoroute 没连先怀疑原理/网表/布局，而非布线器。
domain: general, routing · confidence 0.9

## P6 · 干净初始条件
无人值守启动从干净 GUI 进程开始（杀旧、开新、开工程、激活可编辑页、验证桥与上下文），避免旧窗口/陈旧桥状态/前台冲突。
domain: bridge · confidence 0.85

## P7 · 正负经验都入库，定期蒸馏
成功记"这样有效"、失败记"这样无效/有害"，都带证据。定期归纳去重、解矛盾、提升、剪枝，形成更高阶知识。
domain: memory · confidence 0.9

## P8 · EDA 原生工程是唯一设计真相
预览/CSV/占位走线不是成品。"可投板"只在检查全过或逐条列出有据豁免时才说。
domain: general · confidence 0.9
