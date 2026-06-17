# 14 · 分层网络化记忆 + 蒸馏

让 skill 越用越强：把每轮的正负经验沉淀、归纳、蒸馏成更高阶的知识，并能快速重载。

## 1. 三层结构

```
L0 情景（episodic）   每轮原始教训/惊讶/失败；带时间戳、项目、标签、正负标记、证据
      │  蒸馏（聚类→去重→解矛盾）
      ▼
L1 Playbook（领域规则）  按领域沉淀的可复用规则：jlceda-control / schematic / pcb / export / sourcing …
      │  再蒸馏（跨领域归纳）
      ▼
L2 原则（principles）   元策略：如"不靠返回值靠回读"、"整体对象边界检查"、"先 checkpoint 再大胆试"
```

目录：`../memory/L0-episodic/`、`../memory/L1-playbooks/`、`../memory/L2-principles/`、索引 `../memory/INDEX.md`、条目 schema `../memory/schema/memory-entry.schema.json`。

## 2. 记忆条目是图节点（网络化）

每条记忆带元数据（见 schema），关键字段：

| 字段 | 含义 |
|------|------|
| `id` | 稳定唯一 id |
| `layer` | L0/L1/L2 |
| `valence` | positive（这样做有效）/ negative（这样做无效或有害） |
| `confidence` | 0–1，证据越强越高 |
| `evidence` | 运行/截图/DRC/计数等证据指针 |
| `domain[]`,`tags[]`,`project` | 检索维度 |
| `links[]` | 指向相关条目 id（形成图：一条布线教训链接它适用的器件/网类/封装） |
| `supersedes[]` | 取代了哪些旧条目（蒸馏时据此清理） |
| `status` | active / deprecated / contradicted |
| `created_at`,`last_validated_at` | 时间，用于解矛盾与剪枝 |

**正负都要记。** 失败经验同样宝贵——它把"别再踩的坑"显式化。

## 3. 运行期三个动作

1. **运行前重载**：`python3 ../scripts/memory_index.py --query "<项目/板名/器件/网名/jlceda/bridge>"`，读最相关 1–3 条 L1/L2 + 项目 L0；同时检索旧体系 `~/.codex/memories/`。命中当作工作约束。
2. **运行中查询**：遇到具体子问题（某 API 形状、某封装）即查对应 domain。
3. **运行后写入**（End-of-Run 学习门）：把本轮可复用教训写成 L0 条目（正负、证据、links）。

## 4. 蒸馏协议（`memory_distill.py` + LLM 判断）

触发：每 N 轮或 L0 体积超阈值。步骤：

1. **聚类**：按 `domain`/`tags` 把 L0 聚到候选主题。
2. **去重**：合并语义重复，保留证据最强表述。
3. **解矛盾**：互斥经验用 `last_validated_at` + 证据强度裁决；败者标 `contradicted` 并记原因（**保留教训，不直接删**）。
4. **提升**：稳定、跨项目复现的规律 → L1；跨领域规律 → L2。
5. **剪枝**：失效/被 `supersedes`/低置信且久未验证 → 降级或归档。
6. **重建索引**：更新 `INDEX.md` 供下轮快速重载。

蒸馏本身也是"受控试验"：先对 `memory/` 打快照再改，避免误删有价值经验。

## 5. 与旧体系衔接

- **通用经验**（可随 skill 分发）写本 skill 的 `../memory/`。
- **项目专属经验**仍可写 `~/.codex/memories/extensions/ad_hoc/notes/`。
- `memory_index.py` 同时检索两处。
- 旧 SKILL.md 的 Recent reusable lessons 已**种子化**进 `../memory/L1-playbooks/`（见该目录文件）。

## 6. 借鉴

Reflexion（言语化自我反馈）、ExpeL（从轨迹抽可复用经验）、分层程序性记忆 / HiMem 等 2025 代理记忆研究。落地为"文件 + 索引 + 脚本"，无需外部向量库即可起步；后续可平滑接入嵌入检索。
