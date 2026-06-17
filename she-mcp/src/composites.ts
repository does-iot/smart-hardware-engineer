/**
 * 高层复合工具（she-mcp 本地编排）—— 把"机械重复、要算坐标/要发很多条命令"的活
 * 全部封装成**一次工具调用**：模型只给核心参数，这里本地计算所有几何/坐标/孔位/网格，
 * 再经网关把若干原语 op 并发下发，最后回读，返回**紧凑摘要**（不回吐成百上千坐标）。
 *
 * 目的：增效率、减 token。模型只负责"想核心参数"，剩下交给本地代码。
 *
 * 工具一览（均为 op=null 的本地复合工具）：
 *   jlceda_sch_autoPlace      原理图自动布局：分区+分页+避图框，一次落图
 *   jlceda_pcb_boardOutline   常见板框（rect/rounded/circle/obround/86盒/poly）+机械孔
 *   jlceda_pcb_arrange        PCB 器件网格排布（移动已有器件）
 *   jlceda_pcb_viaStitch      GND 缝合/铺铜打孔过孔阵列
 *   jlceda_pcb_copperPour     铺铜区（板框内缩 clearance）
 *   jlceda_lib_resolveBom     批量 BOM→搜索项（缓存，N 次在线搜并为 1 次）
 *   jlceda_mfg_exportAll      一键导出 Gerber+CPL+BOM+网表(+DXF)
 *   jlceda_pcb_applyRules     批量建网类/差分对（规则表→落地）
 */

import * as partcache from "./partcache.js";
import { planLayout } from "./layout.js";
import type { PlanOptions, CompIn } from "./layout.js";
import {
  boardOutline, mountingHolePattern, viaGrid, insetRect, insetPolygon, arrangeGrid,
} from "./geometry.js";
import type { Pt } from "./geometry.js";
import type { ToolDef, ToolCtx, ToolResult, JsonSchema } from "./tools.js";

/* ------------------------------- 小工具 ------------------------------- */
function obj(properties: Record<string, unknown>, required: string[] = [], additional = false): JsonSchema {
  return { type: "object", properties, required, additionalProperties: additional };
}
function off(p: Pt, o: Pt): Pt { return { x: p.x + o.x, y: p.y + o.y }; }
function originOf(args: any): Pt { const o = args.origin || {}; return { x: num(o.x, 0), y: num(o.y, 0) }; }
function num(v: any, d: number): number { return typeof v === "number" && isFinite(v) ? v : d; }

/** 有限并发地跑一批异步任务，收集成功/失败。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (it: T, i: number) => Promise<R>):
  Promise<{ ok: R[]; fail: { index: number; error: string }[] }> {
  const ok: R[] = []; const fail: { index: number; error: string }[] = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { ok.push(await fn(items[idx], idx)); }
      catch (e: any) { fail.push({ index: idx, error: String(e?.message ?? e) }); }
    }
  });
  await Promise.all(workers);
  return { ok, fail };
}

/** 把一个网关请求包成 throw-on-error 的 promise（便于 mapLimit 统计失败）。 */
async function gw(ctx: ToolCtx, op: string, params: Record<string, unknown>, lane?: "fast" | "online" | "slow"): Promise<unknown> {
  const resp = await ctx.gateway.request(op, params, lane ? { lane } : undefined);
  if (!resp.ok) throw new Error(`${op}: ${resp.error || "failed"}`);
  return resp.result;
}

/* ============================ 1) 原理图自动布局 ============================ */
const autoPlaceSchema = obj(
  {
    components: {
      type: "array",
      description: "器件列表，每项 {refdes, role?, lcsc?/cacheKey?/searchItem?(新建用), primitiveId?(重排已有)}。role 见分区规则，缺省按位号前缀猜。",
      items: { type: "object", additionalProperties: true },
    },
    sheet: { type: "string", description: "图纸：A4/A3/A2/A1/A0，默认 A4" },
    orientation: { type: "string", description: "landscape|portrait" },
    pageRect: { type: "object", description: "可选：真实图纸边界{x,y,w,h}（实时回读到就传，最准）", additionalProperties: true },
    keepouts: { type: "array", description: "可选：额外禁布区[{x,y,w,h}]（标题块/明细表）", items: {} },
    margin: { type: "number", description: "内边距，默认 12" },
    gap: { type: "number", description: "器件间距，默认 6" },
    page: { type: "number", description: "只落图这一页（默认 1）；多页时其余页需先建页再分别调用" },
    place: { type: "boolean", description: "默认 true 落图；false 只返回规划方案不动图" },
    verbose: { type: "boolean", description: "默认 false 只回摘要；true 回每个器件坐标" },
  },
  ["components"]
);
async function autoPlaceHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const comps: CompIn[] = (args.components || []).map((c: any) => ({
    refdes: c.refdes, role: c.role, w: c.w, h: c.h, primitiveId: c.primitiveId, searchItem: c.searchItem,
  }));
  const opts: PlanOptions = {
    sheet: args.sheet, orientation: args.orientation, pageRect: args.pageRect,
    keepouts: args.keepouts, margin: args.margin, gap: args.gap,
  };
  const plan = planLayout(comps, opts);
  const targetPage = num(args.page, 1);
  const place = args.place !== false;

  // 把原始器件(带 lcsc/searchItem)按 refdes 索引，便于放置时取库件
  const byRef: Record<string, any> = {};
  for (const c of args.components || []) byRef[c.refdes] = c;

  const onPage = plan.placements.filter((p) => p.page === targetPage);
  let placed = 0; const failures: { refdes: string; error: string }[] = [];

  if (place) {
    const res = await mapLimit(onPage, 8, async (p) => {
      const src = byRef[p.refdes] || {};
      if (p.primitiveId) {
        // 重排已有器件
        await gw(ctx, "sch.modifyComponent", { primitiveId: p.primitiveId, property: { x: p.x, y: p.y, rotation: p.rotation } });
        return p.refdes;
      }
      // 新建：searchItem 直传，或 lcsc/cacheKey 从离线缓存取
      let searchItem = src.searchItem;
      if (!searchItem) {
        const key = src.lcsc || src.cacheKey;
        if (key) {
          const cached = partcache.get(key);
          if (!cached) throw new Error(`part not cached (key=${key}); run jlceda_lib_resolveBom first`);
          searchItem = cached.item;
        }
      }
      if (!searchItem) throw new Error("no searchItem/lcsc and no primitiveId — nothing to place");
      await gw(ctx, "sch.placeComponent", { searchItem, x: p.x, y: p.y, rotation: p.rotation });
      return p.refdes;
    });
    placed = res.ok.length;
    for (const f of res.fail) failures.push({ refdes: onPage[f.index]?.refdes, error: f.error });
  }

  const readback = place ? await safeReq(ctx, "sch.getAllComponents", {}) : undefined;
  const zones = plan.pages.find((pg) => pg.page === targetPage)?.zones;
  return {
    result: {
      sheet: plan.pages[0]?.sheet, pages: plan.summary.pages, targetPage,
      byZone: plan.summary.byZone, placed, failures, unplaced: plan.summary.unplaced,
      multiPageNote: plan.summary.pages > 1
        ? `共 ${plan.summary.pages} 页：本次落图第 ${targetPage} 页。其余页请先 jlceda_dmt_createSchematicPage 建页并切过去，再用 page=N 重调。`
        : undefined,
      zones,
      placements: args.verbose ? plan.placements : undefined,
    },
    readback,
    meta: { engine: "layout.planLayout", local: true },
  };
}

/* ============================ 2) 常见板框 + 机械孔 ============================ */
const boardOutlineSchema = obj(
  {
    shape: { type: "string", description: "rect|rounded|circle|obround|box86|poly" },
    w: { type: "number" }, h: { type: "number" }, r: { type: "number", description: "圆角半径(rounded)" },
    d: { type: "number", description: "直径(circle)" },
    points: { type: "array", description: "poly 顶点 [[x,y],...]", items: {} },
    origin: { type: "object", description: "板框原点偏移{x,y}，默认{0,0}", additionalProperties: true },
    layer: { type: "number", description: "可选：板框层 id（默认 BoardOutline）" },
    lineWidth: { type: "number", description: "可选：线宽，默认 0.2" },
    net: { type: "string", description: "可选：板框 net（一般空）" },
    mountingHoles: {
      type: "object",
      description: "可选机械孔：{pattern:corners|row|circle|box86, count?, margin?, d?, spacing?, radius?, cx?, cy?}",
      additionalProperties: true,
    },
  },
  ["shape"]
);
async function boardOutlineHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const o = boardOutline(args.shape, args);
  const origin = originOf(args);
  const verts = o.vertices.map((p) => off(p, origin));

  // 板框：矩形且无偏移 → 原生 setOutlineRect；否则 createOutline(任意顶点)
  let outline: unknown;
  if (o.rectFast && origin.x === 0 && origin.y === 0) {
    outline = await safeReq(ctx, "pcb.setOutlineRect", { w: o.bbox.w, h: o.bbox.h, lineWidth: args.lineWidth, net: args.net });
  } else {
    outline = await safeReq(ctx, "pcb.createOutline", { vertices: verts, layer: args.layer, lineWidth: args.lineWidth, net: args.net });
  }

  // 机械孔
  let holes: any[] = [];
  if (args.mountingHoles) {
    const hs = mountingHolePattern(o.bbox, args.mountingHoles).map((h) => ({ ...h, x: h.x + origin.x, y: h.y + origin.y }));
    const res = await mapLimit(hs, 8, (h) => gw(ctx, "pcb.mountingHole", { ref: h.ref, x: h.x, y: h.y, d: h.d }));
    holes = hs;
    if (res.fail.length) {
      return { result: { shape: o.shape, bbox: o.bbox, outline, holesPlanned: hs.length, holesFailed: res.fail.length, failures: res.fail }, isError: true, error: "部分机械孔创建失败" };
    }
  }
  return { result: { shape: o.shape, bbox: o.bbox, vertices: verts.length, outline, holes: holes.length }, meta: { engine: "geometry.boardOutline", local: true } };
}

/* ============================ 3) PCB 器件网格排布 ============================ */
const arrangeSchema = obj(
  {
    components: { type: "array", description: "[{primitiveId, rotation?}]（移动已有 PCB 器件）", items: {} },
    area: { type: "object", description: "排布区域{x,y,w,h}", additionalProperties: true },
    cell: { type: "object", description: "单元尺寸{w,h}，默认{10,10}", additionalProperties: true },
    gap: { type: "number", description: "间距，默认 4" },
    layer: { type: "number", description: "可选：目标层" },
  },
  ["components", "area"]
);
async function arrangeHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const items = args.components || [];
  const cell = args.cell || { w: 10, h: 10 };
  const pts = arrangeGrid(items.length, args.area, cell, num(args.gap, 4));
  const res = await mapLimit(items, 8, (c: any, i: number) =>
    gw(ctx, "pcb.placeComponent", { primitiveId: c.primitiveId, x: pts[i].x, y: pts[i].y, rotation: c.rotation, layer: args.layer }));
  const readback = await safeReq(ctx, "pcb.getAllComponents", {});
  return { result: { arranged: res.ok.length, failures: res.fail, total: items.length }, readback, meta: { engine: "geometry.arrangeGrid", local: true } };
}

/* ============================ 4) 过孔阵列（GND 缝合） ============================ */
const viaStitchSchema = obj(
  {
    net: { type: "string", description: "网名，通常 GND" },
    bbox: { type: "object", description: "区域尺寸{w,h}", additionalProperties: true },
    origin: { type: "object", description: "原点偏移{x,y}，默认{0,0}", additionalProperties: true },
    pitch: { type: "number", description: "过孔间距，默认 5" },
    margin: { type: "number", description: "边距，默认 2" },
    keepouts: { type: "array", description: "可选禁布区[{x,y,w,h}]", items: {} },
    holeDiameter: { type: "number", description: "钻孔，默认 0.3" },
    diameter: { type: "number", description: "焊盘，默认 0.6" },
    viaType: { type: "string", description: "过孔类型，默认 'through'" },
    max: { type: "number", description: "安全上限，默认 2000" },
  },
  ["net", "bbox"]
);
async function viaStitchHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const origin = originOf(args);
  let pts = viaGrid(args.bbox, { pitch: args.pitch, margin: args.margin, keepouts: args.keepouts })
    .map((p) => off(p, origin));
  const max = num(args.max, 2000);
  const capped = pts.length > max;
  if (capped) pts = pts.slice(0, max);
  const res = await mapLimit(pts, 12, (p) => gw(ctx, "pcb.createVia", {
    net: args.net, x: p.x, y: p.y,
    holeDiameter: num(args.holeDiameter, 0.3), diameter: num(args.diameter, 0.6), viaType: args.viaType || "through",
  }));
  return { result: { net: args.net, placed: res.ok.length, requested: pts.length, capped, failures: res.fail.length }, meta: { engine: "geometry.viaGrid", local: true } };
}

/* ============================ 5) 铺铜区 ============================ */
const copperPourSchema = obj(
  {
    net: { type: "string", description: "网名，通常 GND" },
    layer: { type: "number", description: "铜层 id（1顶/2底/...）" },
    bbox: { type: "object", description: "板框尺寸{w,h}（矩形板）", additionalProperties: true },
    vertices: { type: "array", description: "或直接给板框顶点[[x,y]/{x,y}]", items: {} },
    origin: { type: "object", description: "原点偏移{x,y}", additionalProperties: true },
    clearance: { type: "number", description: "离板边内缩 clearance，默认 0.5" },
  },
  ["net", "layer"]
);
async function copperPourHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const origin = originOf(args);
  const clr = num(args.clearance, 0.5);
  let boundary: Pt[];
  if (args.bbox) boundary = insetRect(args.bbox, clr);
  else if (Array.isArray(args.vertices)) {
    const vs: Pt[] = args.vertices.map((v: any) => (Array.isArray(v) ? { x: v[0], y: v[1] } : v));
    boundary = insetPolygon(vs, clr);
  } else return { result: null, isError: true, error: "需给 bbox{w,h} 或 vertices" };
  const verts = boundary.map((p) => off(p, origin));
  const r = await safeReq(ctx, "pcb.copperArea", { net: args.net, layer: args.layer, vertices: verts, clearance: clr });
  return { result: { net: args.net, layer: args.layer, boundary: verts.length, area: r }, meta: { engine: "geometry.inset", local: true } };
}

/* ============================ 6) 批量 BOM 解析 ============================ */
const resolveBomSchema = obj(
  {
    lcscIds: { type: "array", description: "LCSC 编号数组，如 ['C25804','C14663']", items: { type: "string" } },
    bom: { type: "array", description: "或 BOM 行 [{lcsc, refdes?}]", items: {} },
    refresh: { type: "boolean", description: "忽略缓存强制在线" },
  },
  []
);
async function resolveBomHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const ids: string[] = [];
  for (const x of args.lcscIds || []) if (typeof x === "string") ids.push(partcache.normalizeKey(x));
  for (const row of args.bom || []) if (row?.lcsc) ids.push(partcache.normalizeKey(row.lcsc));
  const uniq = Array.from(new Set(ids));
  const refresh = args.refresh === true;

  const cached = refresh ? [] : uniq.filter((id) => partcache.get(id));
  const misses = uniq.filter((id) => !cached.includes(id));
  let fetched = 0; const missing: string[] = [];

  if (misses.length) {
    try {
      const result = await gw(ctx, "lib.getByLcsc", { lcscIds: misses }, "online");
      const itemArr: unknown[] = Array.isArray(result) ? result : result != null ? [result] : [];
      itemArr.forEach((item, i) => { try { partcache.store(misses[i] ?? misses[0], item, { lcsc: misses[i] }); fetched++; } catch { /* */ } });
      for (const id of misses) if (!partcache.get(id)) missing.push(id);
    } catch (e: any) {
      for (const id of misses) if (!partcache.get(id)) missing.push(id);
      return { result: { total: uniq.length, fromCache: cached.length, fetchedOnline: fetched, missing }, isError: missing.length > 0, error: missing.length ? `部分未解析: ${String(e?.message ?? e)}` : undefined };
    }
  }
  return {
    result: { total: uniq.length, fromCache: cached.length, fetchedOnline: fetched, missing, cacheFile: partcache.cacheFilePath(), cacheEntries: partcache.size() },
    meta: { note: "解析后即可用 jlceda_sch_autoPlace / jlceda_sch_placeComponent 传 lcsc 离线放置", local: true },
  };
}

/* ============================ 7) 一键制造导出 ============================ */
const exportAllSchema = obj(
  {
    prefix: { type: "string", description: "文件名前缀（如工程名）" },
    gerber: { type: "boolean", description: "默认 true" }, cpl: { type: "boolean", description: "默认 true" },
    bom: { type: "boolean", description: "默认 true" }, netlist: { type: "boolean", description: "默认 true" },
    dxf: { type: "boolean", description: "默认 false" },
  },
  ["prefix"]
);
async function exportAllHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const want: [string, string][] = [];
  const on = (k: string, def: boolean) => (args[k] === undefined ? def : !!args[k]);
  if (on("gerber", true)) want.push(["mfg.gerber", "gerber"]);
  if (on("cpl", true)) want.push(["mfg.cpl", "cpl"]);
  if (on("bom", true)) want.push(["mfg.bom", "bom"]);
  if (on("netlist", true)) want.push(["mfg.netlist", "netlist"]);
  if (on("dxf", false)) want.push(["mfg.dxf", "dxf"]);

  const exported: string[] = []; const failed: { kind: string; error: string }[] = [];
  await Promise.all(want.map(async ([op, kind]) => {
    try { await gw(ctx, op, { fileName: args.prefix }); exported.push(kind); }
    catch (e: any) { failed.push({ kind, error: String(e?.message ?? e) }); }
  }));
  return { result: { prefix: args.prefix, exported, failed }, isError: failed.length > 0, error: failed.length ? "部分导出失败" : undefined };
}

/* ============================ 8) 批量设计规则（网类/差分） ============================ */
const applyRulesSchema = obj(
  {
    netClasses: { type: "array", description: "[{name, nets:[...], color?}]", items: {} },
    diffPairs: { type: "array", description: "[{name, positiveNet, negativeNet}]", items: {} },
  },
  []
);
async function applyRulesHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const ncs = args.netClasses || []; const dps = args.diffPairs || [];
  const r1 = await mapLimit(ncs, 6, (nc: any) => gw(ctx, "pcb.createNetClass", { name: nc.name, nets: nc.nets, color: nc.color }));
  const r2 = await mapLimit(dps, 6, (dp: any) => gw(ctx, "pcb.createDiffPair", { name: dp.name, positiveNet: dp.positiveNet, negativeNet: dp.negativeNet }));
  const fail = [...r1.fail, ...r2.fail];
  return { result: { netClasses: r1.ok.length, diffPairs: r2.ok.length, failures: fail }, isError: fail.length > 0, error: fail.length ? "部分规则创建失败" : undefined };
}

/* ============================ 9) 可靠开/切文档（替代像素点项目树） ============================ */
const openSchema = obj(
  {
    type: { type: "string", description: "schematic|page|pcb（默认 schematic）" },
    name: { type: "string", description: "按名字模糊匹配（含子串，取最短命中；如 'P1'/'PCB1'）" },
    index: { type: "number", description: "或按序号(0基)选" },
    uuid: { type: "string", description: "或直接给文档 UUID（最准）" },
    schematicUuid: { type: "string", description: "type=page 时可选：限定某原理图下的页" },
    splitScreenId: { type: "string", description: "可选：分屏 id" },
  },
  []
);
async function openDocHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const type = (args.type || "schematic").toLowerCase();
  let uuid: string | undefined = args.uuid;
  let pool: any[] = [];
  if (!uuid) {
    if (type === "pcb") pool = await listArray(ctx, "dmt.listPcbs", {});
    else if (type === "page") pool = await listArray(ctx, "dmt.listSchematicPages", { schematicUuid: args.schematicUuid });
    else pool = await listArray(ctx, "dmt.listSchematics", {});
    uuid = pickUuid(pool, args.name, args.index);
    if (!uuid) {
      return {
        result: { type, available: pool.map(briefDoc) },
        isError: true,
        error: `未找到匹配文档(type=${type}, name=${args.name ?? ""}, index=${args.index ?? ""})。从 available 选一个 uuid 重试。`,
      };
    }
  }
  // 打开 + 回读确认（用 sys.context 看活动文档变化）
  await gw(ctx, "dmt.openDocument", { documentUuid: uuid, splitScreenId: args.splitScreenId });
  const ctxInfo: any = await safeReq(ctx, "sys.context", {});
  return {
    result: {
      opened: uuid, type,
      active: briefContext(ctxInfo),
      pickedFrom: args.uuid ? "uuid" : args.name ? `name~${args.name}` : `index:${args.index ?? "(only)"}`,
    },
    meta: { engine: "dmt.open", local: true, note: "经 eda API 切文档，不依赖像素点项目树/菜单" },
  };
}

/* ============================ 10) 常见菜单命令（API 化，不点像素） ============================ */
const MENU_MAP: Record<string, { op: string; pick?: (a: any) => Record<string, unknown> }> = {
  newSchematic: { op: "dmt.createSchematic", pick: (a) => ({ boardName: a.name }) },
  newSchematicPage: { op: "dmt.createSchematicPage", pick: (a) => ({ schematicUuid: a.schematicUuid }) },
  newPcb: { op: "dmt.createPcb", pick: (a) => ({ boardName: a.name }) },
  zoomToAll: { op: "dmt.zoomToAll", pick: (a) => ({ tabId: a.tabId }) },
  saveSchematic: { op: "sch.save" },
  savePcb: { op: "pcb.save" },
  erc: { op: "sch.erc" },
  drc: { op: "pcb.drc" },
  importChanges: { op: "pcb.importChanges", pick: (a) => ({ uuid: a.uuid }) },
  listSchematics: { op: "dmt.listSchematics" },
  listPcbs: { op: "dmt.listPcbs" },
  startRatline: { op: "pcb.startRatline" },
};
const menuSchema = obj(
  {
    command: { type: "string", description: "菜单命令：newSchematic|newSchematicPage|newPcb|zoomToAll|saveSchematic|savePcb|erc|drc|importChanges|listSchematics|listPcbs|startRatline" },
    name: { type: "string", description: "newSchematic/newPcb 的名字" },
    schematicUuid: { type: "string" }, uuid: { type: "string" }, tabId: { type: "string" },
  },
  ["command"]
);
async function menuHandler(args: Record<string, any>, ctx: ToolCtx): Promise<ToolResult> {
  const m = MENU_MAP[args.command];
  if (!m) return { result: { available: Object.keys(MENU_MAP) }, isError: true, error: `未知菜单命令 '${args.command}'。可用见 available。` };
  const params = m.pick ? m.pick(args) : {};
  try {
    const resp = await ctx.gateway.request(m.op, params);
    if (!resp.ok) return { result: resp.result, readback: resp.readback, isError: true, error: resp.error, rootcause: resp.rootcause };
    const note = args.command === "importChanges"
      ? "若 JLCEDA 弹出『应用修改』模态(GUI 唯一必须人工的一步)：按 Return 确认即可，勿用像素点。" : undefined;
    return { result: { command: args.command, op: m.op, result: resp.result }, readback: resp.readback, meta: { local: true, note } };
  } catch (e: any) {
    return { result: null, isError: true, error: String(e?.message ?? e), rootcause: "bridge" };
  }
}

/* ------------------------------- 收尾小工具 ------------------------------- */
/** 把一次列文档请求拿成数组（结果可能是数组或 {list}/{items} 包装）。 */
async function listArray(ctx: ToolCtx, op: string, params: Record<string, unknown>): Promise<any[]> {
  const resp = await ctx.gateway.request(op, params);
  if (!resp.ok) throw new Error(`${op}: ${resp.error || "failed"}`);
  const r: any = resp.result;
  if (Array.isArray(r)) return r;
  if (r && Array.isArray(r.list)) return r.list;
  if (r && Array.isArray(r.items)) return r.items;
  return r != null ? [r] : [];
}
/** 容错取 uuid：优先 index，其次 name 子串(取最短命中)，再次池中唯一项。字段名未知→扫所有字符串值。 */
function pickUuid(pool: any[], name?: string, index?: number): string | undefined {
  if (!pool.length) return undefined;
  if (typeof index === "number" && pool[index]) return uuidOf(pool[index]);
  if (name) {
    const key = String(name).toLowerCase();
    const hits = pool
      .map((d) => ({ d, label: labelOf(d) }))
      .filter((x) => x.label.toLowerCase().includes(key))
      .sort((a, b) => a.label.length - b.label.length);
    if (hits.length) return uuidOf(hits[0].d);
    return undefined;
  }
  if (pool.length === 1) return uuidOf(pool[0]);
  return undefined;
}
function uuidOf(d: any): string | undefined {
  return d?.uuid ?? d?.documentUuid ?? d?.id ?? d?.docUuid ?? d?.pageUuid;
}
function labelOf(d: any): string {
  return String(d?.name ?? d?.friendlyName ?? d?.title ?? d?.docName ?? d?.pageName ?? uuidOf(d) ?? "");
}
function briefDoc(d: any) { return { uuid: uuidOf(d), name: labelOf(d) }; }
function briefContext(c: any) {
  if (!c) return null;
  return { project: c?.project?.friendlyName ?? c?.project?.name, schPage: c?.schPage?.name ?? c?.schPage, pcb: c?.pcb?.name ?? c?.pcb };
}

/** 包一次网关请求为 ToolResult-friendly：失败抛错由上层 catch；成功返回 {result, readback}。 */
async function safeReq(ctx: ToolCtx, op: string, params: Record<string, unknown>): Promise<unknown> {
  const resp = await ctx.gateway.request(op, params);
  if (!resp.ok) throw new Error(`${op}: ${resp.error || "failed"}`);
  return resp.readback ?? resp.result;
}

/* ------------------------------- 导出工具表 ------------------------------- */
export const COMPOSITE_TOOLS: ToolDef[] = [
  { name: "jlceda_sch_autoPlace", description: "原理图自动布局：按功能分区(电源/主控/模拟/RF/接口/无源)摆放、避开图框/标题块、自动分页，一次落图。模型只给 {components:[{refdes,role,lcsc}], sheet}。[本地计算]", inputSchema: autoPlaceSchema, op: null, lane: "fast", handler: autoPlaceHandler },
  { name: "jlceda_pcb_boardOutline", description: "一键画常见板框 rect/rounded/circle/obround/86盒/poly + 机械孔阵列。模型只给形状与核心尺寸。[本地计算]", inputSchema: boardOutlineSchema, op: null, lane: "fast", handler: boardOutlineHandler },
  { name: "jlceda_pcb_arrange", description: "把一组已有 PCB 器件网格排布到指定区域(批量移动)。[本地计算]", inputSchema: arrangeSchema, op: null, lane: "fast", handler: arrangeHandler },
  { name: "jlceda_pcb_viaStitch", description: "GND 缝合/铺铜打孔：在区域内按 pitch 生成过孔阵列并落图。[本地计算]", inputSchema: viaStitchSchema, op: null, lane: "fast", handler: viaStitchHandler },
  { name: "jlceda_pcb_copperPour", description: "铺铜区：按板框内缩 clearance 生成边界并铺铜(GND)。[本地计算]", inputSchema: copperPourSchema, op: null, lane: "fast", handler: copperPourHandler },
  { name: "jlceda_lib_resolveBom", description: "批量把 BOM 的 LCSC 解析成库搜索项并缓存（N 次在线搜并为 1 次，后续全离线放置）。[本地缓存]", inputSchema: resolveBomSchema, op: null, lane: "online", handler: resolveBomHandler },
  { name: "jlceda_mfg_exportAll", description: "一键导出 Gerber+CPL+BOM+网表(+DXF)，统一前缀。模型只给 prefix。[本地编排]", inputSchema: exportAllSchema, op: null, lane: "fast", handler: exportAllHandler },
  { name: "jlceda_pcb_applyRules", description: "批量建网类/差分对（规则表→落地）。[本地编排]", inputSchema: applyRulesSchema, op: null, lane: "fast", handler: applyRulesHandler },
  { name: "jlceda_dmt_open", description: "可靠开/切文档(原理图/页/PCB)：按名/序号/uuid 经 eda API 切换+回读确认，**替代不可靠的像素点项目树/菜单**。模型给 {type,name} 即可。[本地编排]", inputSchema: openSchema, op: null, lane: "fast", handler: openDocHandler },
  { name: "jlceda_menu", description: "常见菜单命令 API 化(新建原理图/页/PCB、缩放、保存、ERC/DRC、导入变更、列文档、飞线)，**不用像素点菜单**。给 {command}。[本地编排]", inputSchema: menuSchema, op: null, lane: "fast", handler: menuHandler },
];
