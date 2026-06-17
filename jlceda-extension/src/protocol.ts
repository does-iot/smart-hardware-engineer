/**
 * SHE 网关协议 —— she-mcp(客户端) ↔ jlceda-extension 网关(服务端) 的共享契约。
 * --------------------------------------------------------------------------
 * 本文件是 she-mcp/src/protocol.ts 的**自包含拷贝**（不跨包 import），
 * 扩展侧与 MCP 侧必须实现同一份。两端按 `id` 多路复用、并发在飞、按 lane 超时。
 *
 * 设计目标（针对现成 MCP 的不可靠根因）：
 *  - **请求 id 多路复用**：每个请求带唯一 id，响应按 id 匹配 → 多请求并发在飞，
 *    一个慢调用(在线库搜索)不再阻塞后面的（消除队头阻塞）。
 *  - **每调用硬超时**：客户端给每个请求设超时；超时即 reject 并向网关发 __cancel__。
 *  - **读/写/慢在线分道**：op 标注 lane，客户端按 lane 用不同超时；慢在线 op 单独时限。
 *  - **心跳/重连**：__ping__/__pong__ 探活；断开自动重连，重连时拒绝所有在飞请求。
 */

export type Lane = "fast" | "online" | "slow";

/** 客户端 → 网关 */
export interface GwRequest {
  id: string;
  op: string; // 见 OPS
  params?: Record<string, unknown>;
  lane?: Lane;
  /** 可选一次性 token；网关启用 token 校验时必填 */
  token?: string;
}

/** 网关 → 客户端 */
export interface GwResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  /** 不靠返回值靠回读：写操作回带一次独立读取快照 */
  readback?: unknown;
  error?: string;
  /** 根因分类，便于上层 replan：schematic|netlist|placement|bridge|library|timeout */
  rootcause?: string;
}

/** 控制帧（op 以 __ 包裹）。控制帧也走 GwRequest 的 op 字段。 */
export const CTRL = {
  PING: "__ping__",
  PONG: "__pong__",
  CANCEL: "__cancel__", // params: { target: <requestId> }
  HELLO: "__hello__", // 网关启动后广播；含版本/能力
  LOG: "__log__", // 扩展→she-mcp 单向上报日志：params:{level,msg,data,t}
} as const;

/** 根因分类常量 */
export type RootCause =
  | "schematic"
  | "netlist"
  | "placement"
  | "bridge"
  | "library"
  | "timeout";

/**
 * 操作清单（grounded in references/20-jlceda-api-reference.md）。
 * lane 决定默认超时：fast≈8s，online≈20s，slow≈30s。
 */
export const OPS: Record<string, { lane: Lane; desc: string }> = {
  // ---- 上下文/只读（fast） ----
  "sys.context": { lane: "fast", desc: "当前工程/原理图页/PCB（= eda_context）" },
  "sch.getAllComponents": { lane: "fast", desc: "原理图所有器件（回读用）" },
  "sch.getAllWires": { lane: "fast", desc: "原理图所有导线" },
  "pcb.getNetlist": { lane: "fast", desc: "PCB 网表（回读 pinInfoMap）" },
  "pcb.getAllComponents": { lane: "fast", desc: "PCB 所有器件（分批 id）" },

  // ---- 库/选型 ----
  "lib.getByLcsc": { lane: "online", desc: "按 LCSC 编号取件（确定性，优先用）" },
  "lib.search": { lane: "slow", desc: "关键词搜库（在线慢；单关键词；时限内拿不到就回缓存/离线）" },

  // ---- 原理图写（fast 本地） ----
  "sch.placeComponent": { lane: "fast", desc: "放置器件(传完整搜索项)+回读修补BOM属性" },
  "sch.wire": { lane: "fast", desc: "画导线" },
  "sch.netFlag": { lane: "fast", desc: "网络标识(GND/Power...)" },
  "sch.netPort": { lane: "fast", desc: "网络端口(IN/OUT/BI)" },
  "sch.erc": { lane: "fast", desc: "ERC 检查" },
  "sch.save": { lane: "fast", desc: "保存原理图" },

  // ---- 原理图→PCB / PCB 写 ----
  "pcb.importChanges": { lane: "fast", desc: "从原理图导入变更(回读netlist;GUI可能需点应用修改)" },
  "pcb.setOutlineRect": { lane: "fast", desc: "原生 polyline 矩形板框" },
  "pcb.createOutline": { lane: "fast", desc: "任意形状板框(vertices/sourceArray;曲线折线近似;createPolygon失败回退逐边)" },
  "pcb.copperArea": { lane: "fast", desc: "铺铜/填充区(net,layer,vertices);铺铜API best-effort 见TODO" },
  "pcb.placeComponent": { lane: "fast", desc: "PCB 放置/移动器件" },
  "pcb.createLine": { lane: "fast", desc: "布线(真实铜)" },
  "pcb.createVia": { lane: "fast", desc: "过孔" },
  "pcb.mountingHole": { lane: "fast", desc: "机械孔(非金属化焊盘)" },
  "pcb.drc": { lane: "fast", desc: "PCB DRC" },
  "pcb.save": { lane: "fast", desc: "保存 PCB" },

  // ---- 制造导出 ----
  "mfg.gerber": { lane: "fast", desc: "导出 Gerber(最短调用)" },
  "mfg.cpl": { lane: "fast", desc: "导出坐标 CPL(csv)" },
  "mfg.netlist": { lane: "fast", desc: "导出网表" },

  // ---- 通用 invoke：覆盖全部 eda.* API（删/改/选/自动布线/菜单……）----
  "invoke": { lane: "fast", desc: "调任意 eda.<类>.<方法>(...args)，覆盖全部API。params:{path,args,readback?}。slow op 请传 lane" },

  // ---- 删除 ----
  "sch.deleteComponents": { lane: "fast", desc: "删除原理图器件(primitiveIds)" },
  "sch.deleteWires": { lane: "fast", desc: "删除原理图导线(primitiveIds)" },
  "pcb.deleteComponents": { lane: "fast", desc: "删除PCB器件(primitiveIds)" },
  "pcb.deleteLines": { lane: "fast", desc: "删除PCB走线(primitiveIds)" },
  "pcb.deleteVias": { lane: "fast", desc: "删除过孔(primitiveIds)" },
  "pcb.deletePads": { lane: "fast", desc: "删除焊盘(primitiveIds)" },

  // ---- 修改 / 读取 ----
  "sch.modifyComponent": { lane: "fast", desc: "修改原理图器件(primitiveId, property)" },
  "sch.getComponent": { lane: "fast", desc: "获取原理图器件(primitiveIds)" },
  "sch.getAllPins": { lane: "fast", desc: "获取器件所有引脚(primitiveId)" },
  "pcb.modifyComponent": { lane: "fast", desc: "修改/移动PCB器件(primitiveId, property)" },
  "pcb.modifyPad": { lane: "fast", desc: "修改焊盘(primitiveId, property|net)，修补空net用" },
  "pcb.getComponent": { lane: "fast", desc: "获取PCB器件(primitiveIds)" },

  // ---- 选择控制 ----
  "sch.select": { lane: "fast", desc: "选中原理图图元(primitiveIds)" },
  "sch.clearSelect": { lane: "fast", desc: "清除原理图选中" },
  "sch.getSelected": { lane: "fast", desc: "获取原理图选中图元id" },
  "pcb.select": { lane: "fast", desc: "选中PCB图元(primitiveIds)" },
  "pcb.clearSelect": { lane: "fast", desc: "清除PCB选中" },
  "pcb.getSelected": { lane: "fast", desc: "获取PCB选中图元id" },

  // ---- 自动布局 / 自动布线 / 飞线 / FreeRouting ----
  "sch.autoLayout": { lane: "slow", desc: "原理图自动布局(props)" },
  "sch.autoRouting": { lane: "slow", desc: "原理图自动连线(props)；返回{}≠连上，回读wires" },
  "pcb.startRatline": { lane: "slow", desc: "计算飞线" },
  "pcb.importSes": { lane: "slow", desc: "导入 FreeRouting SES 结果(file)" },
  "pcb.importAutoRouteJson": { lane: "slow", desc: "导入自动布线 JSON(file)" },
  "pcb.getDsn": { lane: "fast", desc: "导出 DSN 给 FreeRouting(fileName)" },

  // ---- 层 / 网类 / 差分 / 网络 ----
  "pcb.setLayers": { lane: "fast", desc: "设置铜层数(numberOfLayers, 2/4)" },
  "pcb.getAllLayers": { lane: "fast", desc: "获取所有层" },
  "pcb.createNetClass": { lane: "fast", desc: "创建网类(name, nets, color?)" },
  "pcb.createDiffPair": { lane: "fast", desc: "创建差分对(name, positiveNet, negativeNet)" },
  "pcb.getAllNets": { lane: "fast", desc: "获取所有网名" },

  // ---- 制造导出（补充）----
  "mfg.bom": { lane: "fast", desc: "导出BOM(fileName, fileType?, template?)" },
  "mfg.dxf": { lane: "fast", desc: "导出DXF(fileName, layers?, objects?)" },

  // ---- 文档树 / 常见菜单 ----
  "dmt.openDocument": { lane: "fast", desc: "按UUID打开文档(documentUuid, splitScreenId?)" },
  "dmt.listSchematics": { lane: "fast", desc: "列出所有原理图(getAllSchematicsInfo)" },
  "dmt.listSchematicPages": { lane: "fast", desc: "列出原理图页(schematicUuid?)" },
  "dmt.listPcbs": { lane: "fast", desc: "列出所有PCB(getAllPcbsInfo)" },
  "dmt.createSchematic": { lane: "fast", desc: "新建原理图(boardName)" },
  "dmt.createSchematicPage": { lane: "fast", desc: "新建原理图页(schematicUuid)" },
  "dmt.createPcb": { lane: "fast", desc: "新建PCB(boardName)" },
  "dmt.zoomToAll": { lane: "fast", desc: "缩放到全部图元" },

  // ---- 系统 ----
  "sys.toast": { lane: "fast", desc: "弹toast提示(text)" },
  "sys.log": { lane: "fast", desc: "写编辑器日志(text)" },

  // ---- 逃生舱 ----
  "eval": { lane: "fast", desc: "在 eda 上下文执行任意 JS（需 allowEval）" },
};

export const DEFAULT_TIMEOUT_MS: Record<Lane, number> = {
  fast: 8000,
  online: 20000,
  slow: 30000,
};
