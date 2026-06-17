# L1 Playbook · skill-authoring（技能自身的工程化）

> domain: general, capability —— 维护本 skill 时的教训。

## ❌ SKILL.md frontmatter 的 description 含 ": "（冒号+空格）会让整技能被静默跳过
YAML frontmatter 里未加引号的标量值若包含 `: `（冒号后跟空格），会被解析成嵌套映射，触发
`mapping values are not allowed here`，导致 Codex 无法解析 frontmatter、**静默跳过整个 skill**（表现为"找不到该 skill"）。
2026-06-16 实测：description 写 `...JLCEDA/EasyEDA Pro: turn requirements...` 即触发；改为 `Pro to turn` 后恢复。
修法（任一）：① 去掉/改写 `: `（如 `Pro to turn`）；② 用引号包裹整个 description；③ 用块标量 `description: |` 多行写法（chronicle 技能即用此法）。
落地校验：改完用 `python3 -c` + `yaml.safe_load` 解析 frontmatter，确认 `keys=[name, description]`，再同步到 `~/.codex/skills/` 安装副本。
confidence 0.95 · tags: skill, yaml, frontmatter, discovery
evidence: 安装后新会话找不到 skill；yaml.safe_load 抛 ScannerError line/col 指向 'Pro: turn'

## ✅ 任何 YAML/JSON/脚本改动后，先解析校验再同步安装副本
工作目录源改完，务必：解析校验（YAML/JSON/py_compile）→ 再 `cp` 到 `~/.codex/skills/<name>/` → 在安装位置复跑一次。
不要只改源不同步，或只同步不校验。
confidence 0.85 · tags: skill, sync, verify
