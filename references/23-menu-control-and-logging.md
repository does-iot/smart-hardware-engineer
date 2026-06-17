# 23 · 菜单/开文档用 API（别点像素）+ 日志可观测

## 1. 为什么"点菜单/点项目树"又慢又不稳（根因）

JLCEDA 专业版是 **Electron 套壳**（Chromium + Web 前端）。它的顶部菜单（文件/编辑/视图/高级…）、
"SHE 网关"头部菜单、项目树，**几乎都是 Web 渲染的 HTML/Canvas**，不是 macOS 原生 `NSMenu`：

| 现象 | 根因 |
|------|------|
| 点开菜单后菜单项位置每次不同、点偏 | Web 菜单**带动画、相对窗口定位**，单张截图预测不到落点 |
| computer-use 坐标和实际点击错位、卡半天 | **HiDPI/Retina 缩放映射偏差**：实测窗口顶部的点被判成屏幕底部的"程序坞" → 垂直轴错位 |
| 偶尔点中却没反应/点到别的项 | 套壳菜单需 hover 态、动画未完成就点会丢失 |

> 结论：**像素点一个"会动 + Web 渲染 + HiDPI 偏移"的菜单，本质不可靠**。不是参数调一调能根治的。

## 2. 对策：所有菜单/开文档走 `eda.*` API（确定性 + 回读）

我们运行在 `eda` 上下文（扩展网关里），JLCEDA 把这些菜单动作都开放了 API。**用身份(UUID)寻址、用回读确认**，
不依赖窗口是否在前台、不受动画/缩放影响。

### 2.1 开/切文档：`jlceda_dmt_open`（替代点项目树）
模型只给 `{type, name}`，本地解析 UUID 再切，并回读确认：
```jsonc
{ "type": "pcb" }                 // 打开（唯一的）PCB
{ "type": "schematic", "name": "P1" }  // 名字模糊匹配(含子串、取最短命中)
{ "type": "page", "index": 1 }    // 按序号
{ "uuid": "xxxx" }                // 直接给 UUID 最准
```
内部：`dmt.listSchematics/listSchematicPages/listPcbs` 列出 → 容错匹配 UUID（字段名未知也能扫所有字符串值）
→ `dmt_EditorControl.openDocument(uuid)` → 回读 `sys.context` 看活动文档是否切过去。匹配不到会**回列可选项**让你选。

### 2.2 常见菜单命令：`jlceda_menu`
```jsonc
{ "command": "newPcb", "name": "Board1" }
{ "command": "zoomToAll" }
{ "command": "erc" } / { "command": "drc" } / { "command": "importChanges" }
{ "command": "saveSchematic" } / { "command": "savePcb" } / { "command": "startRatline" }
{ "command": "listSchematics" } / { "command": "listPcbs" }
```
映射到既有 API op，一次调用 + 回读。

### 2.3 唯一可能仍需 GUI 的一步：导入变更的"应用修改"模态
`pcb.importChanges` 后 JLCEDA 有时弹出**「应用修改」模态对话框**——这是个真·原生/前端模态，API 不一定能关。
**只在这一步**用键盘 `Return` 确认（computer-use 发一次按键，**不要用像素点**）。其它一律 API。

## 3. 日志可观测：`jlceda_logs`（看"那边"在干什么）

排障不再靠猜。三处日志汇聚成一条流，Codex 用 `jlceda_logs` 读：

```
JLCEDA 扩展(eda 上下文) --__log__帧--> she-mcp logger --文件+内存环--> jlceda_logs 读取
   source=eda（op▶/op✓/op✗、连上、重拨…）        source=mcp（连入/断开/超时/心跳/监听失败）
```

- **she-mcp 侧**(`logger.ts`)：连接/断开/替换/心跳丢失/请求超时/监听失败，写入
  `~/.codex/smart-hardware-engineer/she-gateway.log`（超 ~2MB 截断保留尾部）+ 内存环 800 条。
- **扩展侧**(`gateway.ts` 的 `glog`)：每个 op 的 `op▶/op✓(带耗时ms+回读)/op✗`、未知 op、连上、
  重拨(新 WS id)、register 失败、网关启停 —— 同时写编辑器日志(`eda.sys_Log`)并经 `__log__` 帧上报 she-mcp。
- **读取**：`jlceda_logs {limit?, level?(debug|info|warn|error), source?(mcp|eda|tool), contains?}`，
  纯本地、永不阻塞、不打网关。`source=eda` 就是 JLCEDA 那边的真实运行情况。

**排障套路**：通道异常 → 先 `jlceda_status` 看连没连上 → 再 `jlceda_logs {level:'warn'}` 看最近告警/超时/重拨；
某 op 卡 → `jlceda_logs {contains:'op名'}` 看它在 eda 侧 `op▶` 后有没有 `op✓/op✗`、耗时多少。

## 4. 与 computer-use 的边界（重要）

- **JLCEDA 的菜单/开文档/视图/检查/导出/新建 → 一律 `jlceda_*` API**（本文上述工具）。
- computer-use 仅保留给：① 启动/前置 JLCEDA 进程（见 references/19）；② `importChanges` 的"应用修改"模态按 `Return`。
- 不要再用 computer-use 去点 JLCEDA 的 Web 菜单/项目树——那正是"坐标错位、卡半天"的来源。
