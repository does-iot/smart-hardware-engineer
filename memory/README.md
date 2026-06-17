# memory · 分层网络化记忆库

设计见 `../references/14-memory-system.md`。

## 结构

```
memory/
├── INDEX.md            快速重载索引（运行前读）
├── schema/             记忆条目 JSON Schema
├── L0-episodic/        每轮原始教训（JSON，一文件一条或数组）；正负都记
├── L1-playbooks/       按领域蒸馏的可复用规则（markdown）：
│   ├── jlceda-control.md  bridge.md  schematic.md  pcb.md  export.md
├── L2-principles/      最高阶元策略：principles.md
```

## 三个动作

| 时机 | 命令/做法 |
|------|-----------|
| 运行前重载 | `python3 ../scripts/memory_index.py --query "<项目/板名/器件/网名/jlceda/bridge>"` |
| 运行中查询 | 针对具体子问题查对应 domain 文件 |
| 运行后写入 | 把可复用教训写成 L0 JSON 条目（schema 见 `schema/`） |

## 蒸馏

`python3 ../scripts/memory_distill.py --report` 产出蒸馏建议（聚类/重复/矛盾/可提升候选）。
人（或 LLM）据此做语义合并与提升，先 `checkpoint.py` 快照 `memory/` 再改。

## 与旧体系

- 通用经验（可随 skill 分发）放这里。
- 项目专属经验仍可写 `~/.codex/memories/extensions/ad_hoc/notes/`。
- `memory_index.py` 同时检索两处（用 `--also ~/.codex/memories`）。
- 本库 L1 已用旧 skill 的 Recent reusable lessons 种子化。
