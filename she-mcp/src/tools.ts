/**
 * tools —— MCP 工具清单 + 特殊 handler。
 *
 * 规则：OPS 里每个 op 各生成一个工具，命名 `jlceda_<op 把 '.' 换成 '_'>`，
 * 例如 `sch.placeComponent` → `jlceda_sch_placeComponent`。
 * 每个工具带一份按 references/20 参数名拟定的 JSON input schema。
 *
 * 另加两个非 op 工具：
 *   - `jlceda_status`：返回网关状态 + 缓存大小（不打网关）。
 *   - `jlceda_eval`：在 eda 上下文执行任意 JS（逃生舱，env SHE_ALLOW_EVAL=1 才放行）。
 *
 * 两个工具集成离线优先选型缓存（partcache）：
 *   - `jlceda_lib_getByLcsc`：先查缓存命中即返回；未命中打网关后写缓存。
 *   - `jlceda_sch_placeComponent`：若只给了 lcsc/cacheKey 而无完整 searchItem，
 *     从缓存取 item 再放置 → 放置永远走 fast lane，不再回打慢在线库。
 */

import { Gateway } from "./gateway.js";
import * as partcache from "./partcache.js";
import { Lane, OPS } from "./protocol.js";
import { COMPOSITE_TOOLS } from "./composites.js";
import { tail as logTail, logFilePath, ringSize, type LogLevel, type LogSource } from "./logger.js";

/** JSON Schema 子集（够 MCP inputSchema 用）。 */
export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

/** 工具调用的上下文（注入网关）。 */
export interface ToolCtx {
  gateway: Gateway;
}

/** 工具调用结果（统一交给 index.ts 包成 MCP content）。 */
export interface ToolResult {
  /** 主要结果（来自网关 result，或本地计算）。 */
  result: unknown;
  /** 回读快照（写操作的独立读取确认；可空）。 */
  readback?: unknown;
  /** 是否出错（用于 MCP isError）。 */
  isError?: boolean;
  /** 错误信息。 */
  error?: string;
  /** 根因分类（透传网关 rootcause）。 */
  rootcause?: string;
  /** 调试元信息（命中缓存/走了哪条 lane 等）。 */
  meta?: Record<string, unknown>;
}

/** 一个 MCP 工具定义。 */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** 对应的网关 op（非 op 工具为 null）。 */
  op: string | null;
  lane: Lane;
  /**
   * 可选的自定义 handler。给出则由它处理（可整合缓存/网关）；
   * 不给出则走默认 handler：直接 gateway.request(op, params)。
   */
  handler?: (args: Record<string, unknown>, ctx: ToolCtx, def: ToolDef) => Promise<ToolResult>;
}

/* --------------------------- 通用 schema 片段 --------------------------- */

const COORD = {
  x: { type: "number", description: "X 坐标（文档单位）" },
  y: { type: "number", description: "Y 坐标（文档单位）" },
};
const ROT_MIRROR = {
  rotation: { type: "number", description: "旋转角度（可选）" },
  mirror: { type: "boolean", description: "是否镜像（可选）" },
};

/** 把任意 schema 包装成标准 object schema。 */
function obj(properties: Record<string, unknown>, required: string[] = [], additional = false): JsonSchema {
  return { type: "object", properties, required, additionalProperties: additional };
}

/** op → 该工具的 input schema（参数名取自 references/20-jlceda-api-reference.md §3）。 */
const OP_SCHEMAS: Record<string, JsonSchema> = {
  // ---- 通用 invoke（覆盖全部 eda.* API：删/改/选/自动布线/菜单……）----
  "invoke": obj(
    {
      path: { type: "string", description: "eda 方法路径，如 'sch_PrimitiveComponent.delete'（类名/方法见 references/20）" },
      args: { type: "array", description: "传给该方法的参数数组（顺序同官方签名；无参可省略）" },
      readback: {
        type: "object",
        description: "可选回读：{path,args}，写后独立读取一次确认效果",
        properties: { path: { type: "string" }, args: { type: "array" } },
        additionalProperties: false,
      },
    },
    ["path"]
  ),

  // ---- 上下文/只读 ----
  "sys.context": obj({}),
  "sch.getAllComponents": obj({
    componentType: { type: "string", description: "可选：器件类型过滤" },
    allSchematicPages: { type: "boolean", description: "可选：是否跨所有原理图页" },
  }),
  "sch.getAllWires": obj({ net: { type: "string", description: "可选：按网名过滤" } }),
  "pcb.getNetlist": obj({ type: { type: "string", description: "可选：网表类型" } }),
  "pcb.getAllComponents": obj({
    layer: { type: "string", description: "可选：层(EPCB_LayerId)过滤" },
    primitiveLock: { type: "boolean", description: "可选：是否包含锁定图元" },
  }),

  // ---- 库/选型 ----
  "lib.getByLcsc": obj(
    {
      lcscIds: {
        type: "array",
        items: { type: "string" },
        description: "LCSC 编号数组，如 ['C25804']。也可用单个 lcscId。",
      },
      lcscId: { type: "string", description: "单个 LCSC 编号（便捷写法）" },
      libraryUuid: { type: "string", description: "可选：库 UUID" },
      allowMultiMatch: { type: "boolean", description: "可选：允许多匹配" },
      refresh: { type: "boolean", description: "可选：忽略缓存强制走在线库" },
    },
    []
  ),
  "lib.search": obj(
    {
      keyword: { type: "string", description: "搜索关键词（只传 key 最稳，别填其余可选项）" },
      libraryUuid: { type: "string", description: "可选：库 UUID" },
      classification: { type: "string", description: "可选：分类" },
      symbolType: { type: "string", description: "可选：符号类型" },
      itemsOfPage: { type: "number", description: "可选：每页条数" },
      page: { type: "number", description: "可选：页码" },
    },
    ["keyword"]
  ),

  // ---- 原理图写 ----
  "sch.placeComponent": obj(
    {
      searchItem: {
        type: "object",
        description: "完整 ILIB_DeviceSearchItem（来自 lib.search/getByLcsc）。不要只传 {uuid}。",
        additionalProperties: true,
      },
      lcsc: { type: "string", description: "替代 searchItem：给 LCSC 编号，从离线缓存取完整项放置。" },
      cacheKey: { type: "string", description: "替代 searchItem：给缓存键（LCSC 或 MPN）。" },
      ...COORD,
      subPartName: { type: "string", description: "可选：子件名" },
      ...ROT_MIRROR,
      addIntoBom: { type: "boolean", description: "可选：是否加入 BOM" },
      addIntoPcb: { type: "boolean", description: "可选：是否加入 PCB" },
    },
    ["x", "y"]
  ),
  "sch.wire": obj(
    {
      line: { type: "array", description: "折线点序列 [x1,y1,x2,y2,...] 或点数组", items: {} },
      net: { type: "string", description: "网名字符串" },
      color: { type: "string", description: "可选：颜色" },
      lineWidth: { type: "number", description: "可选：线宽" },
      lineType: { type: "string", description: "可选：线型" },
    },
    ["line", "net"]
  ),
  "sch.netFlag": obj(
    {
      identification: { type: "string", description: "网络标识类型，如 GND/Power" },
      net: { type: "string", description: "网名字符串" },
      ...COORD,
      ...ROT_MIRROR,
    },
    ["identification", "net", "x", "y"]
  ),
  "sch.netPort": obj(
    {
      direction: { type: "string", description: "端口方向：IN/OUT/BI" },
      net: { type: "string", description: "网名字符串" },
      ...COORD,
      ...ROT_MIRROR,
    },
    ["direction", "net", "x", "y"]
  ),
  "sch.erc": obj({
    strict: { type: "boolean", description: "可选：严格模式" },
    userInterface: { type: "boolean", description: "可选：是否走 GUI" },
    includeVerboseError: { type: "boolean", description: "可选：详细错误" },
  }),
  "sch.save": obj({}),

  // ---- 原理图→PCB / PCB 写 ----
  "pcb.importChanges": obj({ uuid: { type: "string", description: "可选：原理图 UUID" } }),
  "pcb.setOutlineRect": obj(
    {
      w: { type: "number", description: "板框宽" },
      h: { type: "number", description: "板框高" },
      x: { type: "number", description: "可选：原点 X（默认 0）" },
      y: { type: "number", description: "可选：原点 Y（默认 0）" },
      lineWidth: { type: "number", description: "可选：线宽" },
    },
    ["w", "h"]
  ),
  "pcb.placeComponent": obj(
    {
      component: { type: "object", description: "完整搜索项或已有器件引用", additionalProperties: true },
      primitiveId: { type: "string", description: "替代 component：移动已有器件时给其 primitiveId" },
      layer: { type: "string", description: "层(EPCB_LayerId)" },
      ...COORD,
      rotation: { type: "number", description: "可选：旋转" },
      primitiveLock: { type: "boolean", description: "可选：锁定" },
    },
    ["x", "y"]
  ),
  "pcb.createLine": obj(
    {
      net: { type: "string", description: "网名" },
      layer: { type: "string", description: "层(EPCB_LayerId)" },
      startX: { type: "number" },
      startY: { type: "number" },
      endX: { type: "number" },
      endY: { type: "number" },
      lineWidth: { type: "number", description: "线宽" },
      primitiveLock: { type: "boolean", description: "可选：锁定" },
    },
    ["net", "layer", "startX", "startY", "endX", "endY", "lineWidth"]
  ),
  "pcb.createVia": obj(
    {
      net: { type: "string" },
      ...COORD,
      holeDiameter: { type: "number", description: "钻孔直径" },
      diameter: { type: "number", description: "焊盘直径" },
      viaType: { type: "string", description: "过孔类型" },
      blindViaName: { type: "string", description: "可选：盲埋孔设计规则名" },
      solderMaskExpansion: { type: "number", description: "可选：阻焊扩展" },
      primitiveLock: { type: "boolean", description: "可选：锁定" },
    },
    ["net", "x", "y", "holeDiameter", "diameter", "viaType"]
  ),
  "pcb.mountingHole": obj(
    {
      ref: { type: "string", description: "焊盘编号/位号" },
      ...COORD,
      d: { type: "number", description: "孔径（M3 用 3.2）" },
    },
    ["x", "y", "d"]
  ),
  "pcb.drc": obj({
    strict: { type: "boolean", description: "可选：严格模式" },
    userInterface: { type: "boolean", description: "可选：是否走 GUI" },
    includeVerboseError: { type: "boolean", description: "可选：详细错误" },
  }),
  "pcb.save": obj({ uuid: { type: "string", description: "可选：PCB UUID" } }),

  // ---- 制造导出 ----
  "mfg.gerber": obj(
    {
      fileName: { type: "string", description: "导出文件名/前缀" },
      colorSilkscreen: { type: "boolean", description: "可选" },
      unit: { type: "string", description: "可选：单位" },
      layers: { type: "array", items: {}, description: "可选：层集合" },
    },
    ["fileName"]
  ),
  "mfg.cpl": obj(
    {
      fileName: { type: "string", description: "导出文件名/前缀" },
      fileType: { type: "string", description: "文件类型（默认 csv）", default: "csv" },
      unit: { type: "string", description: "可选：单位" },
    },
    ["fileName"]
  ),
  "mfg.netlist": obj(
    {
      fileName: { type: "string", description: "导出文件名/前缀" },
      netlistType: { type: "string", description: "可选：网表类型" },
    },
    ["fileName"]
  ),

  // ---- 逃生舱 ----
  eval: obj(
    {
      code: { type: "string", description: "在 eda 上下文执行的 JS 源码（await eda.* ...）" },
    },
    ["code"]
  ),
};

/* --------------------------- 默认 + 特殊 handler --------------------------- */

/** 默认 handler：直接把 args 当 params 转发给网关。 */
async function defaultHandler(
  args: Record<string, unknown>,
  ctx: ToolCtx,
  def: ToolDef
): Promise<ToolResult> {
  if (!def.op) {
    return { result: null, isError: true, error: `tool ${def.name} has no op and no handler` };
  }
  const timeoutMs = popTimeout(args);
  try {
    const resp = await ctx.gateway.request(def.op, args, { timeoutMs });
    if (!resp.ok) {
      return { result: resp.result, readback: resp.readback, isError: true, error: resp.error, rootcause: resp.rootcause };
    }
    return { result: resp.result, readback: resp.readback };
  } catch (err: any) {
    return { result: null, isError: true, error: String(err?.message ?? err), rootcause: "bridge" };
  }
}

/** lib.getByLcsc：离线优先。命中缓存直接返回；未命中打网关并写缓存。 */
async function getByLcscHandler(
  args: Record<string, unknown>,
  ctx: ToolCtx,
  def: ToolDef
): Promise<ToolResult> {
  const refresh = args.refresh === true;
  const ids = collectLcscIds(args);

  // 全部命中缓存且非强制刷新 → 直接离线返回，不打慢在线库。
  if (!refresh && ids.length > 0) {
    const hits = ids.map((id) => partcache.get(id));
    if (hits.every((h) => h)) {
      return {
        result: hits.map((h) => h!.item),
        meta: { source: "cache", keys: ids, lane: "offline" },
      };
    }
  }

  // 未全命中：走网关在线取件，再把每条写入缓存。
  const timeoutMs = popTimeout(args);
  try {
    const params: Record<string, unknown> = { ...args };
    delete params.refresh;
    delete params.lcscId;
    params.lcscIds = ids.length ? ids : args.lcscIds;
    const resp = await ctx.gateway.request("lib.getByLcsc", params, { timeoutMs });
    if (!resp.ok) {
      // 在线失败：兜底尝试缓存（哪怕只部分命中也比挂死强）。
      const fallback = ids.map((id) => partcache.get(id)?.item).filter(Boolean);
      if (fallback.length) {
        return { result: fallback, meta: { source: "cache-fallback", keys: ids }, };
      }
      return { result: resp.result, isError: true, error: resp.error, rootcause: resp.rootcause || "library" };
    }
    cacheSearchItems(resp.result, ids);
    return { result: resp.result, readback: resp.readback, meta: { source: "online", cached: true } };
  } catch (err: any) {
    // 超时/断连：兜底缓存。
    const fallback = ids.map((id) => partcache.get(id)?.item).filter(Boolean);
    if (fallback.length) {
      return { result: fallback, meta: { source: "cache-fallback", keys: ids, note: String(err?.message ?? err) } };
    }
    return { result: null, isError: true, error: String(err?.message ?? err), rootcause: "library" };
  }
}

/**
 * sch.placeComponent：放置走 fast lane。
 * 若调用方给了 lcsc/cacheKey 而非完整 searchItem，从缓存取完整 item 再放 →
 * 放置永远不回打慢在线库（杜绝队头阻塞的根因）。
 */
async function placeComponentHandler(
  args: Record<string, unknown>,
  ctx: ToolCtx,
  def: ToolDef
): Promise<ToolResult> {
  const params: Record<string, unknown> = { ...args };
  let resolvedFrom: string | null = null;

  if (!params.searchItem) {
    const key = (params.cacheKey as string) || (params.lcsc as string);
    if (key) {
      const cached = partcache.get(key);
      if (cached) {
        params.searchItem = cached.item;
        resolvedFrom = `cache:${partcache.normalizeKey(key)}`;
      } else {
        return {
          result: null,
          isError: true,
          rootcause: "library",
          error:
            `part not in offline cache (key=${key}). Resolve it online once via jlceda_lib_getByLcsc ` +
            `(which caches it), then place. This keeps placement on the fast lane.`,
        };
      }
    }
  }
  delete params.lcsc;
  delete params.cacheKey;

  const timeoutMs = popTimeout(args);
  try {
    const resp = await ctx.gateway.request("sch.placeComponent", params, { timeoutMs });
    if (!resp.ok) {
      return { result: resp.result, readback: resp.readback, isError: true, error: resp.error, rootcause: resp.rootcause };
    }
    return { result: resp.result, readback: resp.readback, meta: resolvedFrom ? { resolvedFrom } : undefined };
  } catch (err: any) {
    return { result: null, isError: true, error: String(err?.message ?? err), rootcause: "bridge" };
  }
}

/** jlceda_status：纯本地，返回网关状态 + 缓存信息（不打网关）。 */
async function statusHandler(_args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolResult> {
  const st = ctx.gateway.status();
  return {
    result: {
      gateway: st,
      cache: { file: partcache.cacheFilePath(), entries: partcache.size() },
      hint: st.connected
        ? "gateway connected"
        : "gateway NOT connected — install & start the JLCEDA extension gateway (see ../jlceda-extension/)",
    },
  };
}

/** jlceda_logs：纯本地，返回最近日志（含扩展经 __log__ 上报的 eda 侧运行情况）。永不阻塞、不打网关。 */
async function logsHandler(args: Record<string, unknown>, _ctx: ToolCtx): Promise<ToolResult> {
  const entries = logTail({
    limit: typeof args.limit === "number" ? (args.limit as number) : undefined,
    level: args.level as LogLevel | undefined,
    source: args.source as LogSource | undefined,
    contains: typeof args.contains === "string" ? (args.contains as string) : undefined,
  });
  return {
    result: {
      file: logFilePath(),
      ringSize: ringSize(),
      count: entries.length,
      entries,
    },
    meta: { local: true, hint: "source=eda 是 JLCEDA 扩展那边上报的运行情况；mcp 是 she-mcp 自身" },
  };
}

/** jlceda_eval：逃生舱。需 env SHE_ALLOW_EVAL=1。 */
async function evalHandler(args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolResult> {
  if (process.env.SHE_ALLOW_EVAL !== "1") {
    return {
      result: null,
      isError: true,
      error: "jlceda_eval is disabled. Set env SHE_ALLOW_EVAL=1 to enable raw JS eval (use with care).",
    };
  }
  const timeoutMs = popTimeout(args);
  try {
    const resp = await ctx.gateway.request("eval", { code: args.code }, { timeoutMs });
    if (!resp.ok) {
      return { result: resp.result, isError: true, error: resp.error, rootcause: resp.rootcause };
    }
    return { result: resp.result, readback: resp.readback };
  } catch (err: any) {
    return { result: null, isError: true, error: String(err?.message ?? err), rootcause: "bridge" };
  }
}

/* --------------------------- 工具集构建 --------------------------- */

const SPECIAL_HANDLERS: Record<string, ToolDef["handler"]> = {
  "lib.getByLcsc": getByLcscHandler,
  "sch.placeComponent": placeComponentHandler,
};

/** op 名 → 工具名。 */
export function opToToolName(op: string): string {
  return `jlceda_${op.replace(/\./g, "_")}`;
}

/** 构建完整工具数组（每 op 一个 + status + eval）。 */
export function buildTools(): ToolDef[] {
  const tools: ToolDef[] = [];

  for (const [op, meta] of Object.entries(OPS)) {
    if (op === "eval") continue; // eval 单独建（带门控 handler）
    const schema = OP_SCHEMAS[op] ?? obj({}, [], true);
    tools.push({
      name: opToToolName(op),
      description: `${meta.desc} [lane=${meta.lane}]`,
      inputSchema: schema,
      op,
      lane: meta.lane,
      handler: SPECIAL_HANDLERS[op] ?? defaultHandler,
    });
  }

  // 非 op：状态
  tools.push({
    name: "jlceda_status",
    description: "返回 SHE 网关连接状态、在飞请求数与离线缓存信息（不打网关，永不阻塞）。",
    inputSchema: obj({}),
    op: null,
    lane: "fast",
    handler: statusHandler,
  });

  // 逃生舱：eval（门控）
  tools.push({
    name: "jlceda_eval",
    description: "逃生舱：在 eda 上下文执行任意 JS（需 env SHE_ALLOW_EVAL=1）。",
    inputSchema: OP_SCHEMAS["eval"],
    op: "eval",
    lane: "fast",
    handler: evalHandler,
  });

  // 日志：读取最近运行情况（含扩展上报的 eda 侧）
  tools.push({
    name: "jlceda_logs",
    description: "读取 SHE 通道最近日志（含 JLCEDA 扩展经 __log__ 上报的 eda 侧运行情况）。排障/了解'那边'在干什么用。参数 {limit,level,source,contains}，纯本地不阻塞。",
    inputSchema: obj({
      limit: { type: "number", description: "返回条数上限，默认 100" },
      level: { type: "string", description: "最低级别过滤：debug|info|warn|error" },
      source: { type: "string", description: "来源过滤：mcp(she-mcp自身)|eda(JLCEDA扩展上报)|tool" },
      contains: { type: "string", description: "子串过滤（匹配 msg/data）" },
    }),
    op: null,
    lane: "fast",
    handler: logsHandler,
  });

  // 高层复合工具（本地计算 + 编排原语，模型只给核心参数；见 composites.ts）
  for (const t of COMPOSITE_TOOLS) tools.push(t);

  return tools;
}

/** 工具名 → 定义 的索引。 */
export function buildToolIndex(): Map<string, ToolDef> {
  const m = new Map<string, ToolDef>();
  for (const t of buildTools()) m.set(t.name, t);
  return m;
}

/* --------------------------- 小工具 --------------------------- */

/** 从 args 里取出并删除可选的 timeoutMs（调用方可覆盖默认超时）。 */
function popTimeout(args: Record<string, unknown>): number | undefined {
  const v = args.timeoutMs;
  if (typeof v === "number" && v > 0) {
    delete args.timeoutMs;
    return v;
  }
  if ("timeoutMs" in args) delete args.timeoutMs;
  return undefined;
}

/** 归一收集 lcscIds（兼容 lcscId 单值与 lcscIds 数组）。 */
function collectLcscIds(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof args.lcscId === "string") out.push(partcache.normalizeKey(args.lcscId));
  if (Array.isArray(args.lcscIds)) {
    for (const x of args.lcscIds) {
      if (typeof x === "string") out.push(partcache.normalizeKey(x));
    }
  }
  return Array.from(new Set(out));
}

/**
 * 把网关返回的搜索项写入缓存。
 * 结果可能是数组或单项；尽量用每项自带的 LCSC 当键，否则回退到请求里的 id。
 */
function cacheSearchItems(result: unknown, requestedIds: string[]): void {
  const items: unknown[] = Array.isArray(result) ? result : result != null ? [result] : [];
  items.forEach((item, idx) => {
    // 优先用请求 id 当键（一一对应时最准），否则让 partcache 从 item 自行推断。
    const key = requestedIds[idx] ?? requestedIds[0] ?? `idx-${idx}`;
    try {
      partcache.store(key, item, { lcsc: requestedIds[idx] });
    } catch {
      /* 缓存写入失败不致命 */
    }
  });
}
