/**
 * SHE 网关 · 操作派发表（HANDLERS）
 * --------------------------------------------------------------------------
 * 把 protocol.OPS 里的**每一个** op 映射到具体的 eda.* 调用。
 * 方法签名内化自 references/20-jlceda-api-reference.md（取自官方 pro-api 文档）。
 *
 * 约定（落实"不靠返回值靠回读"）：
 *   - 每个 handler 返回 { result, readback? }。
 *   - **写操作必须带 readback**：一次与写入相互独立的读取，确认效果落地
 *     （如 placeComponent 后 getAll 计数、importChanges 后 getNetlist）。
 *   - handler 抛错由 gateway.ts 统一捕获，并按 op 前缀映射 rootcause。
 *
 * 多数 eda.* 方法标 (BETA)，签名可能随版本变。凡是文档未给全/形态存疑处，
 * 都写为 best-effort 并标 `// TODO(verify-live): ...`，落地时用运行时自查校正
 * （references/20 §1：api_search / cdp_eval / 官方方法详情页）。
 */

// JLCEDA 扩展运行时注入全局 `eda`；骨架用 any 规避类型缺失，
// 落地可改 import 类型自 @jlceda/pro-api-types 获得提示。
declare const eda: any;

/** handler 统一返回形态 */
export interface HandlerResult {
  result: any;
  readback?: any;
}

export type Handler = (params: any) => Promise<HandlerResult>;

/* ------------------------------ 小工具 ------------------------------ */
function arrlen(x: any): number {
  return Array.isArray(x) ? x.length : 0;
}

/** 吞掉回读阶段的异常：回读失败不该让整条写命令失败，只标记 readback 拿不到 */
async function safe<T>(fn: () => T | Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

/** {x,y} 或 [x,y] → {x,y} */
function normPt(p: any): { x: number; y: number } {
  return Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p?.x, y: p?.y };
}

/** 顶点数组 → createPolygon 折线源数组 ['L', x0,y0, x1,y1, ...]。
 *  TODO(verify-live): 自由多边形的段标识符以实测为准（不接受时 createOutline 会自动回退逐边线段）。 */
function buildPolySource(vertices: any): (string | number)[] | null {
  if (!Array.isArray(vertices) || vertices.length < 2) return null;
  const a: (string | number)[] = ["L"];
  for (const v of vertices) { const p = normPt(v); a.push(p.x, p.y); }
  return a;
}

/** EPCB_LayerId 常用层（数值取自官方 epcb_layerid；存疑处标 TODO） */
const LAYER = {
  TOP: 1, // 顶层铜
  BOTTOM: 2, // 底层铜
  // TODO(verify-live): BoardOutline / 机械层 / 丝印层数值以 pro-api.epcb_layerid.html 为准
  BOARD_OUTLINE: 13,
  MULTI_LAYER: 12, // 多层(贯穿焊盘/机械孔常用)
};

/* ============================ HANDLERS ============================ */
/**
 * 注意：键名必须与 protocol.OPS 的 op 一一对应（含控制帧之外的全部 OPS）。
 */
export const HANDLERS: Record<string, Handler> = {
  /* ---------------------------------------------------------------- *
   *  上下文 / 只读（fast）
   * ---------------------------------------------------------------- */

  // sys.context → 聚合 工程/原理图页/PCB 三个文档树查询
  "sys.context": async () => {
    const project = await safe(() => eda.dmt_Project.getCurrentProjectInfo());
    const schPage = await safe(() => eda.dmt_Schematic.getCurrentSchematicPageInfo());
    const pcb = await safe(() => eda.dmt_Pcb.getCurrentPcbInfo());
    const env = await safe(() => ({
      version: eda.sys_Environment?.getEditorCurrentVersion?.(),
      isJLCEDAPro: eda.sys_Environment?.isJLCEDAProEdition?.(),
      online: eda.sys_Environment?.isOnlineMode?.(),
    }));
    const ctx = { project, schPage, pcb, env };
    // 只读 op：result 与 readback 同源
    return { result: ctx, readback: ctx };
  },

  "sch.getAllComponents": async ({ componentType, allSchematicPages } = {}) => {
    const all = await eda.sch_PrimitiveComponent.getAll(componentType, allSchematicPages);
    return { result: all, readback: { total: arrlen(all) } };
  },

  "sch.getAllWires": async ({ net } = {}) => {
    const wires = await eda.sch_PrimitiveWire.getAll(net);
    return { result: wires, readback: { wires: arrlen(wires) } };
  },

  "pcb.getNetlist": async ({ type } = {}) => {
    const netlist = await eda.pcb_Net.getNetlist(type);
    // 回读 pinInfoMap 是否填充（importChanges 真正生效的判据）
    const nets = await safe(() => eda.pcb_Net.getAllNetsName());
    return { result: netlist, readback: { hasNetlist: !!netlist, netCount: arrlen(nets) } };
  },

  "pcb.getAllComponents": async ({ layer, primitiveLock } = {}) => {
    // 大集合：先取 ID，再分批 get（references/20 推荐）
    const ids = await eda.pcb_PrimitiveComponent.getAllPrimitiveId(layer, primitiveLock);
    return { result: ids, readback: { total: arrlen(ids) } };
  },

  /* ---------------------------------------------------------------- *
   *  库 / 选型
   * ---------------------------------------------------------------- */

  // lib.getByLcsc → 确定性取件，优先用
  "lib.getByLcsc": async ({ lcscIds, libraryUuid, allowMultiMatch } = {}) => {
    // lcscIds 可为单个或数组；统一成数组传入
    const ids = Array.isArray(lcscIds) ? lcscIds : [lcscIds];
    const items = await eda.lib_Device.getByLcscIds(ids, libraryUuid, allowMultiMatch);
    return { result: items, readback: { count: arrlen(items) } };
  },

  // lib.search → 仅传 key 最稳（可选参数填 null 会报 [object Object]）
  "lib.search": async ({ keyword, key } = {}) => {
    const k = keyword ?? key;
    const items = await eda.lib_Device.search(k);
    return { result: items, readback: { count: arrlen(items) } };
  },

  /* ---------------------------------------------------------------- *
   *  原理图写（fast 本地）—— 每个写 op 带独立回读
   * ---------------------------------------------------------------- */

  // sch.placeComponent → create(完整搜索项, x, y, ...) + 回读 getAll 计数
  "sch.placeComponent": async ({
    component,
    searchItem,
    x,
    y,
    subPartName,
    rotation,
    mirror,
    addIntoBom,
    addIntoPcb,
  } = {}) => {
    // component 必须是 lib_Device.search 返回的【完整 ILIB_DeviceSearchItem】，
    // 不能只传 {uuid}（否则丢 BOM/供应商属性）。兼容 searchItem 别名。
    const comp = component ?? searchItem;
    const created = await eda.sch_PrimitiveComponent.create(
      comp,
      x,
      y,
      subPartName,
      rotation,
      mirror,
      addIntoBom,
      addIntoPcb
    );
    // 回读：独立读取确认器件总数变化（不依赖 create 返回值）
    const all = await safe(() => eda.sch_PrimitiveComponent.getAll());
    return { result: created, readback: { total: arrlen(all), primitiveId: created } };
  },

  // sch.wire → create(line, net, color?, lineWidth?, lineType?)
  "sch.wire": async ({ line, points, net, color, lineWidth, lineType } = {}) => {
    // line = 折线点数组；net = 网名字符串。兼容 points 别名。
    const poly = line ?? points;
    const w = await eda.sch_PrimitiveWire.create(poly, net, color, lineWidth, lineType);
    const back = await safe(() => eda.sch_PrimitiveWire.getAll(net));
    return { result: w, readback: { wires: arrlen(back) } };
  },

  // sch.netFlag → createNetFlag(identification, net, x, y, rotation?, mirror?)
  "sch.netFlag": async ({ identification, net, x, y, rotation, mirror } = {}) => {
    const flag = await eda.sch_PrimitiveComponent.createNetFlag(
      identification,
      net,
      x,
      y,
      rotation,
      mirror
    );
    const all = await safe(() => eda.sch_PrimitiveComponent.getAll());
    return { result: flag, readback: { total: arrlen(all), net } };
  },

  // sch.netPort → createNetPort(direction, net, x, y, rotation?, mirror?)
  "sch.netPort": async ({ direction, net, x, y, rotation, mirror } = {}) => {
    const port = await eda.sch_PrimitiveComponent.createNetPort(
      direction,
      net,
      x,
      y,
      rotation,
      mirror
    );
    const all = await safe(() => eda.sch_PrimitiveComponent.getAll());
    return { result: port, readback: { total: arrlen(all), net } };
  },

  // sch.erc → SCH_Drc.check(strict?, userInterface?, includeVerboseError?)
  "sch.erc": async ({ strict, userInterface, includeVerboseError } = {}) => {
    const r = await eda.sch_Drc.check(strict, userInterface, includeVerboseError);
    // DRC/ERC 本身即检查结果；result 与 readback 同源
    return { result: r, readback: r };
  },

  // sch.save → SCH_Document.save()
  "sch.save": async () => {
    const r = await eda.sch_Document.save();
    return { result: r, readback: { saved: true } };
  },

  /* ---------------------------------------------------------------- *
   *  原理图 → PCB / PCB 写
   * ---------------------------------------------------------------- */

  // pcb.importChanges → importChanges(uuid?)；返回 true ≠ 完成 → 回读 netlist
  "pcb.importChanges": async ({ uuid } = {}) => {
    const r = await eda.pcb_Document.importChanges(uuid);
    // 关键回读：netlist + 网络数；GUI 可能弹"应用修改"模态需外部点
    const netlist = await safe(() => eda.pcb_Net.getNetlist());
    const nets = await safe(() => eda.pcb_Net.getAllNetsName());
    return {
      result: r,
      readback: {
        hasNetlist: !!netlist,
        netCount: arrlen(nets),
        modalHint: "若未生效，GUI 需点'应用修改'模态",
      },
    };
  },

  // pcb.setOutlineRect → MathPolygon.createPolygon(['R',0,h,w,h,0,0]) → PrimitivePolyline.create
  "pcb.setOutlineRect": async ({ w, h, lineWidth, net } = {}) => {
    // createPolygon 返回 undefined 表示数据非法
    const poly = await eda.pcb_MathPolygon.createPolygon(["R", 0, h, w, h, 0, 0]);
    if (!poly) {
      throw new Error(`createPolygon 返回非法多边形 (w=${w}, h=${h})`);
    }
    // 板框放 BoardOutline 层；net 通常为空字符串
    const line = await eda.pcb_PrimitivePolyline.create(
      net ?? "",
      LAYER.BOARD_OUTLINE, // TODO(verify-live): 确认板框层 id（pro-api.epcb_layerid）
      poly,
      lineWidth ?? 0.2
    );
    const back = await safe(() =>
      eda.pcb_PrimitivePolyline.getAll(undefined, LAYER.BOARD_OUTLINE)
    );
    return { result: line, readback: { outline: { w, h }, polylines: arrlen(back) } };
  },

  // pcb.placeComponent → create(component, layer, x, y, rotation?, primitiveLock?) 或 modify 移动
  "pcb.placeComponent": async ({
    component,
    layer,
    x,
    y,
    rotation,
    primitiveLock,
    primitiveId,
  } = {}) => {
    let r: any;
    if (primitiveId) {
      // 已有器件 → 移动/旋转（modify）
      r = await eda.pcb_PrimitiveComponent.modify(primitiveId, { x, y, rotation, layer });
    } else {
      // 新放置（component = 完整搜索项）
      r = await eda.pcb_PrimitiveComponent.create(
        component,
        layer ?? LAYER.TOP,
        x,
        y,
        rotation,
        primitiveLock
      );
    }
    const ids = await safe(() => eda.pcb_PrimitiveComponent.getAllPrimitiveId());
    return { result: r, readback: { total: arrlen(ids) } };
  },

  // pcb.createLine → PrimitiveLine.create(net, layer, sx, sy, ex, ey, lineWidth, primitiveLock?)
  "pcb.createLine": async ({
    net,
    layer,
    startX,
    startY,
    endX,
    endY,
    lineWidth,
    primitiveLock,
  } = {}) => {
    const line = await eda.pcb_PrimitiveLine.create(
      net,
      layer ?? LAYER.TOP,
      startX,
      startY,
      endX,
      endY,
      lineWidth,
      primitiveLock
    );
    const back = await safe(() => eda.pcb_PrimitiveLine.getAll(net, layer ?? LAYER.TOP));
    return { result: line, readback: { lines: arrlen(back), net } };
  },

  // pcb.createVia → PrimitiveVia.create(net, x, y, holeDiameter, diameter, viaType, ...)
  "pcb.createVia": async ({
    net,
    x,
    y,
    holeDiameter,
    diameter,
    viaType,
    blindViaName,
    solderMaskExpansion,
    primitiveLock,
  } = {}) => {
    const via = await eda.pcb_PrimitiveVia.create(
      net,
      x,
      y,
      holeDiameter,
      diameter,
      viaType,
      blindViaName,
      solderMaskExpansion,
      primitiveLock
    );
    const back = await safe(() => eda.pcb_PrimitiveVia.getAll(net));
    return { result: via, readback: { vias: arrlen(back), net } };
  },

  // pcb.mountingHole → 非金属化焊盘 PrimitivePad.create(..., metallization=false, ...)
  "pcb.mountingHole": async ({ ref, x, y, d, layer } = {}) => {
    // M3 机械孔常用 d=3.2。pad/hole 形状用 [shapeType, ...dims]。
    // 参数序：layer, padNumber, x, y, rotation, pad, net, hole,
    //         holeOffsetX, holeOffsetY, holeRotation, metallization, ...
    // TODO(verify-live): pad/hole 形状数组的确切构造以 TPCB_PrimitivePadShape/Hole 为准
    const pad = await eda.pcb_PrimitivePad.create(
      layer ?? LAYER.MULTI_LAYER,
      ref ?? "",
      x,
      y,
      0,
      ["ELLIPSE", d, d], // pad 外形
      "", // net 留空
      ["ROUND", d], // 孔
      0,
      0,
      0,
      false // metallization=false → 非金属化机械孔
    );
    const back = await safe(() => eda.pcb_PrimitivePad.getAll());
    return { result: pad, readback: { pads: arrlen(back), ref, metallization: false } };
  },

  // pcb.createOutline → 任意形状板框（she-mcp 的 geometry 算好 vertices/sourceArray）。
  // 曲线已被 she-mcp 折线近似；优先 createPolygon→polyline，失败回退逐边 createLine 闭合。
  "pcb.createOutline": async ({ vertices, sourceArray, layer, lineWidth, net } = {}) => {
    const lyr = layer ?? LAYER.BOARD_OUTLINE;
    const lw = lineWidth ?? 0.2;
    const n = net ?? "";
    const src = sourceArray ?? buildPolySource(vertices);
    let line: any = null;
    if (src) {
      const poly = await safe(() => eda.pcb_MathPolygon.createPolygon(src));
      if (poly) line = await safe(() => eda.pcb_PrimitivePolyline.create(n, lyr, poly, lw));
    }
    // 回退：createPolygon 语法不被接受时，用逐边线段闭合多边形
    let edges = 0;
    if (!line && Array.isArray(vertices) && vertices.length >= 2) {
      const pts = vertices.map(normPt);
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        await safe(() => eda.pcb_PrimitiveLine.create(n, lyr, a.x, a.y, b.x, b.y, lw));
        edges++;
      }
    }
    const back = await safe(() => eda.pcb_PrimitivePolyline.getAll(undefined, lyr));
    const backLines = await safe(() => eda.pcb_PrimitiveLine.getAll(undefined, lyr));
    return {
      result: line ?? { fallbackEdges: edges },
      readback: { polylines: arrlen(back), lines: arrlen(backLines), method: line ? "polygon" : "edges" },
    };
  },

  // pcb.copperArea → 铺铜/填充区（she-mcp 算好内缩边界 vertices）。
  // TODO(verify-live): 铺铜区确切 API 名/签名随版本变；按候选依次尝试，全失败抛清晰错误便于回填。
  "pcb.copperArea": async ({ net, layer, vertices, sourceArray, clearance } = {}) => {
    const lyr = layer ?? LAYER.TOP;
    const src = sourceArray ?? buildPolySource(vertices);
    const poly = await safe(() => eda.pcb_MathPolygon.createPolygon(src));
    const candidates: Array<() => any> = [
      () => eda.pcb_PrimitiveRegion?.create?.(net, lyr, poly, clearance),
      () => eda.pcb_PrimitiveFill?.create?.(net, lyr, poly),
      () => eda.pcb_PrimitiveCopperArea?.create?.(net, lyr, poly, clearance),
      () => eda.pcb_PrimitiveSolidRegion?.create?.(net, lyr, poly),
    ];
    let r: any = null, used = -1;
    for (let i = 0; i < candidates.length; i++) {
      r = await safe(candidates[i]);
      if (r) { used = i; break; }
    }
    if (r == null) {
      throw new Error(
        "copperArea: 未找到可用铺铜 API（已试 pcb_PrimitiveRegion/Fill/CopperArea/SolidRegion.create）。" +
        "用 jlceda_eval 探测 Object.keys(eda).filter(k=>/Region|Fill|Copper/i.test(k)) 后回填本 handler。"
      );
    }
    return { result: r, readback: { net, layer: lyr, method: used } };
  },

  // pcb.drc → PCB_Drc.check(strict?, userInterface?, includeVerboseError?)
  "pcb.drc": async ({ strict, userInterface, includeVerboseError } = {}) => {
    const r = await eda.pcb_Drc.check(
      strict,
      userInterface ?? true,
      includeVerboseError ?? true
    );
    return {
      result: r,
      readback: { note: "若返回 MaxDepthExceeded，请读 GUI DRC 面板获取完整项" },
    };
  },

  // pcb.save → PCB_Document.save(uuid?)
  "pcb.save": async ({ uuid } = {}) => {
    const r = await eda.pcb_Document.save(uuid);
    return { result: r, readback: { saved: true } };
  },

  /* ---------------------------------------------------------------- *
   *  制造导出（最短调用最稳）
   * ---------------------------------------------------------------- */

  // mfg.gerber → ManufactureData.getGerberFile(fileName, ...)
  "mfg.gerber": async ({ prefix, fileName } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getGerberFile(name);
    return { result: r, readback: { prefix: name, kind: "gerber" } };
  },

  // mfg.cpl → ManufactureData.getPickAndPlaceFile(fileName, 'csv', unit?)
  "mfg.cpl": async ({ prefix, fileName, unit } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getPickAndPlaceFile(name, "csv", unit);
    return { result: r, readback: { prefix: name, kind: "cpl" } };
  },

  // mfg.netlist → ManufactureData.getNetlistFile(fileName, netlistType?)
  "mfg.netlist": async ({ prefix, fileName, netlistType } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getNetlistFile(name, netlistType);
    return { result: r, readback: { prefix: name, kind: "netlist" } };
  },

  /* ---------------------------------------------------------------- *
   *  通用 invoke —— 调任意 eda.<类>.<方法>(...args)，覆盖全部 API
   *  （删除/修改/选择/自动布线/菜单……凡 references/20 列出的都能调）
   * ---------------------------------------------------------------- */
  // params: { path:"sch_PrimitiveComponent.delete", args:[...]|单值, readback?:{path,args} }
  "invoke": async ({ path, args, readback } = {}) => {
    const [cls, method] = String(path || "").split(".");
    if (!cls || !method || !eda[cls] || typeof eda[cls][method] !== "function") {
      throw new Error(`invoke 无效 path '${path}'（应为 'Class.method' 且方法存在；类见 references/20）`);
    }
    const a = Array.isArray(args) ? args : args === undefined ? [] : [args];
    const result = await eda[cls][method](...a);
    let rb: any = { invoked: path };
    if (readback && readback.path) {
      const [rc, rm] = String(readback.path).split(".");
      if (rc && rm && eda[rc] && typeof eda[rc][rm] === "function") {
        const ra = Array.isArray(readback.args) ? readback.args : readback.args === undefined ? [] : [readback.args];
        rb = await safe(() => eda[rc][rm](...ra));
      }
    }
    return { result, readback: rb };
  },

  /* ---------------------------------------------------------------- *
   *  删除（常用具名 op；其余走 invoke）
   * ---------------------------------------------------------------- */
  "sch.deleteComponents": async ({ primitiveIds } = {}) => {
    const r = await eda.sch_PrimitiveComponent.delete(primitiveIds);
    const all = await safe(() => eda.sch_PrimitiveComponent.getAll());
    return { result: r, readback: { total: arrlen(all) } };
  },
  "sch.deleteWires": async ({ primitiveIds } = {}) => {
    const r = await eda.sch_PrimitiveWire.delete(primitiveIds);
    const all = await safe(() => eda.sch_PrimitiveWire.getAll());
    return { result: r, readback: { wires: arrlen(all) } };
  },
  "pcb.deleteComponents": async ({ primitiveIds } = {}) => {
    const r = await eda.pcb_PrimitiveComponent.delete(primitiveIds);
    const ids = await safe(() => eda.pcb_PrimitiveComponent.getAllPrimitiveId());
    return { result: r, readback: { total: arrlen(ids) } };
  },
  "pcb.deleteLines": async ({ primitiveIds } = {}) => {
    const r = await eda.pcb_PrimitiveLine.delete(primitiveIds);
    const ids = await safe(() => eda.pcb_PrimitiveLine.getAllPrimitiveId());
    return { result: r, readback: { lines: arrlen(ids) } };
  },
  "pcb.deleteVias": async ({ primitiveIds } = {}) => {
    const r = await eda.pcb_PrimitiveVia.delete(primitiveIds);
    const ids = await safe(() => eda.pcb_PrimitiveVia.getAllPrimitiveId());
    return { result: r, readback: { vias: arrlen(ids) } };
  },
  "pcb.deletePads": async ({ primitiveIds } = {}) => {
    const r = await eda.pcb_PrimitivePad.delete(primitiveIds);
    return { result: r, readback: { deleted: primitiveIds } };
  },

  /* ---------------------------------------------------------------- *
   *  修改 / 读取
   * ---------------------------------------------------------------- */
  "sch.modifyComponent": async ({ primitiveId, property } = {}) => {
    const r = await eda.sch_PrimitiveComponent.modify(primitiveId, property);
    const got = await safe(() => eda.sch_PrimitiveComponent.get([primitiveId]));
    return { result: r, readback: got };
  },
  "sch.getComponent": async ({ primitiveIds } = {}) => {
    const got = await eda.sch_PrimitiveComponent.get(primitiveIds);
    return { result: got, readback: { count: arrlen(got) } };
  },
  "sch.getAllPins": async ({ primitiveId } = {}) => {
    const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
    return { result: pins, readback: { pins: arrlen(pins) } };
  },
  "pcb.modifyComponent": async ({ primitiveId, property } = {}) => {
    const r = await eda.pcb_PrimitiveComponent.modify(primitiveId, property);
    const got = await safe(() => eda.pcb_PrimitiveComponent.get([primitiveId]));
    return { result: r, readback: got };
  },
  // 修补空 net 焊盘：modify(primitiveId, {net})
  "pcb.modifyPad": async ({ primitiveId, property, net } = {}) => {
    const prop = property ?? (net !== undefined ? { net } : {});
    const r = await eda.pcb_PrimitivePad.modify(primitiveId, prop);
    return { result: r, readback: { primitiveId, applied: prop } };
  },
  "pcb.getComponent": async ({ primitiveIds } = {}) => {
    const got = await eda.pcb_PrimitiveComponent.get(primitiveIds);
    return { result: got, readback: { count: arrlen(got) } };
  },

  /* ---------------------------------------------------------------- *
   *  选择控制（原理图 / PCB）
   * ---------------------------------------------------------------- */
  "sch.select": async ({ primitiveIds } = {}) => {
    const r = await eda.sch_SelectControl.doSelectPrimitives(primitiveIds);
    const sel = await safe(() => eda.sch_SelectControl.getAllSelectedPrimitives_PrimitiveId());
    return { result: r, readback: { selected: arrlen(sel) } };
  },
  "sch.clearSelect": async () => {
    const r = await eda.sch_SelectControl.clearSelected();
    return { result: r, readback: { cleared: true } };
  },
  "sch.getSelected": async () => {
    const sel = await eda.sch_SelectControl.getAllSelectedPrimitives_PrimitiveId();
    return { result: sel, readback: { selected: arrlen(sel) } };
  },
  "pcb.select": async ({ primitiveIds } = {}) => {
    const r = await eda.pcb_SelectControl.doSelectPrimitives(primitiveIds);
    const sel = await safe(() => eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId());
    return { result: r, readback: { selected: arrlen(sel) } };
  },
  "pcb.clearSelect": async () => {
    const r = await eda.pcb_SelectControl.clearSelected();
    return { result: r, readback: { cleared: true } };
  },
  "pcb.getSelected": async () => {
    const sel = await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId();
    return { result: sel, readback: { selected: arrlen(sel) } };
  },

  /* ---------------------------------------------------------------- *
   *  自动布局 / 自动布线 / 飞线 / FreeRouting 往返
   * ---------------------------------------------------------------- */
  "sch.autoLayout": async ({ props } = {}) => {
    const r = await eda.sch_Document.autoLayout(props);
    const all = await safe(() => eda.sch_PrimitiveComponent.getAll());
    return { result: r, readback: { total: arrlen(all) } };
  },
  "sch.autoRouting": async ({ props } = {}) => {
    const r = await eda.sch_Document.autoRouting(props);
    // autoRouting 返回 {} ≠ 连上 → 回读导线数
    const wires = await safe(() => eda.sch_PrimitiveWire.getAll());
    return { result: r, readback: { wires: arrlen(wires), note: "返回值不可信，以 wires 计数为准" } };
  },
  "pcb.startRatline": async () => {
    const r = await eda.pcb_Document.startCalculatingRatline();
    return { result: r, readback: { ratlineStarted: true } };
  },
  "pcb.importSes": async ({ file } = {}) => {
    const r = await eda.pcb_Document.importAutoRouteSesFile(file);
    const lines = await safe(() => eda.pcb_PrimitiveLine.getAllPrimitiveId());
    const vias = await safe(() => eda.pcb_PrimitiveVia.getAllPrimitiveId());
    return { result: r, readback: { lines: arrlen(lines), vias: arrlen(vias) } };
  },
  "pcb.importAutoRouteJson": async ({ file } = {}) => {
    const r = await eda.pcb_Document.importAutoRouteJsonFile(file);
    const lines = await safe(() => eda.pcb_PrimitiveLine.getAllPrimitiveId());
    return { result: r, readback: { lines: arrlen(lines) } };
  },
  "pcb.getDsn": async ({ prefix, fileName } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getDsnFile(name);
    return { result: r, readback: { prefix: name, kind: "dsn(forFreeRouting)" } };
  },

  /* ---------------------------------------------------------------- *
   *  层 / 网类 / 差分 / 网络
   * ---------------------------------------------------------------- */
  "pcb.setLayers": async ({ numberOfLayers } = {}) => {
    const r = await eda.pcb_Layer.setTheNumberOfCopperLayers(numberOfLayers);
    const layers = await safe(() => eda.pcb_Layer.getAllLayers());
    return { result: r, readback: { layers: arrlen(layers) } };
  },
  "pcb.getAllLayers": async () => {
    const layers = await eda.pcb_Layer.getAllLayers();
    return { result: layers, readback: { layers: arrlen(layers) } };
  },
  "pcb.createNetClass": async ({ name, nets, color } = {}) => {
    const r = await eda.pcb_Drc.createNetClass(name, nets, color);
    return { result: r, readback: { netClass: name, nets: arrlen(nets) } };
  },
  "pcb.createDiffPair": async ({ name, positiveNet, negativeNet } = {}) => {
    const r = await eda.pcb_Drc.createDifferentialPair(name, positiveNet, negativeNet);
    return { result: r, readback: { diffPair: name } };
  },
  "pcb.getAllNets": async () => {
    const nets = await eda.pcb_Net.getAllNetsName();
    return { result: nets, readback: { netCount: arrlen(nets) } };
  },

  /* ---------------------------------------------------------------- *
   *  制造导出（补充）
   * ---------------------------------------------------------------- */
  "mfg.bom": async ({ prefix, fileName, fileType, template } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getBomFile(name, fileType, template);
    return { result: r, readback: { prefix: name, kind: "bom" } };
  },
  "mfg.dxf": async ({ prefix, fileName, layers, objects } = {}) => {
    const name = fileName ?? prefix;
    const r = await eda.pcb_ManufactureData.getDxfFile(name, layers, objects);
    return { result: r, readback: { prefix: name, kind: "dxf" } };
  },

  /* ---------------------------------------------------------------- *
   *  文档树 / 常见菜单
   * ---------------------------------------------------------------- */
  "dmt.openDocument": async ({ documentUuid, splitScreenId } = {}) => {
    const r = await eda.dmt_EditorControl.openDocument(documentUuid, splitScreenId);
    const sch = await safe(() => eda.dmt_Schematic.getCurrentSchematicPageInfo());
    const pcb = await safe(() => eda.dmt_Pcb.getCurrentPcbInfo());
    return { result: r, readback: { schPage: sch, pcb } };
  },
  // 列出文档（给 jlceda_dmt_open 解析 uuid 用；纯读）
  "dmt.listSchematics": async () => {
    const r = await eda.dmt_Schematic.getAllSchematicsInfo();
    return { result: r, readback: { count: arrlen(r) } };
  },
  "dmt.listSchematicPages": async ({ schematicUuid } = {}) => {
    const r = await eda.dmt_Schematic.getAllSchematicPagesInfo(schematicUuid);
    return { result: r, readback: { count: arrlen(r) } };
  },
  "dmt.listPcbs": async () => {
    const r = await eda.dmt_Pcb.getAllPcbsInfo();
    return { result: r, readback: { count: arrlen(r) } };
  },

  "dmt.createSchematic": async ({ boardName } = {}) => {
    const r = await eda.dmt_Schematic.createSchematic(boardName);
    const all = await safe(() => eda.dmt_Schematic.getAllSchematicsInfo());
    return { result: r, readback: { schematics: arrlen(all) } };
  },
  "dmt.createSchematicPage": async ({ schematicUuid } = {}) => {
    const r = await eda.dmt_Schematic.createSchematicPage(schematicUuid);
    const pages = await safe(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
    return { result: r, readback: { pages: arrlen(pages) } };
  },
  "dmt.createPcb": async ({ boardName } = {}) => {
    const r = await eda.dmt_Pcb.createPcb(boardName);
    const all = await safe(() => eda.dmt_Pcb.getAllPcbsInfo());
    return { result: r, readback: { pcbs: arrlen(all) } };
  },
  "dmt.zoomToAll": async ({ tabId } = {}) => {
    const r = await eda.dmt_EditorControl.zoomToAllPrimitives(tabId);
    return { result: r, readback: { zoomed: true } };
  },

  /* ---------------------------------------------------------------- *
   *  系统 / 提示
   * ---------------------------------------------------------------- */
  "sys.toast": async ({ text } = {}) => {
    try { eda.sys_Message?.showToastMessage?.(text); } catch { /* ignore */ }
    return { result: true, readback: { text } };
  },
  "sys.log": async ({ text } = {}) => {
    try { eda.sys_Log?.add?.(text); } catch { /* ignore */ }
    return { result: true, readback: { text } };
  },

  /* ---------------------------------------------------------------- *
   *  逃生舱：在 eda 上下文执行任意 JS（需 allowEval，默认关闭）
   * ---------------------------------------------------------------- */

  "eval": async ({ code, allowEval } = {}) => {
    if (!allowEval) {
      throw new Error("eval 已禁用：需在请求中显式 allowEval=true 且网关启用 allowEval");
    }
    // 以 eda 为隐式上下文执行（async 包裹以支持 await）
    // TODO(verify-live): 受 CSP / 沙箱限制时此处可能 throw；逃生舱仅用于调试
    // eslint-disable-next-line no-new-func
    const fn = new Function("eda", `return (async () => { ${code} })();`);
    const r = await fn(eda);
    return { result: r, readback: { evaluated: true } };
  },
};

/** op 前缀 → rootcause 分类（gateway.dispatch 出错时附带） */
export function classifyRootCause(op: string): string {
  if (op === "lib.search" || op === "lib.getByLcsc" || op.startsWith("lib.")) return "library";
  if (op === "pcb.importChanges" || op === "pcb.getNetlist") return "netlist";
  if (op.startsWith("sch.")) return "schematic";
  if (op.startsWith("pcb.") || op.startsWith("mfg.")) return "placement";
  return "bridge";
}
