/**
 * PCB 几何引擎（纯本地计算，零 token）
 * --------------------------------------------------------------------------
 * 把"机械重复、要算坐标"的 PCB 操作全部本地化：模型只给核心参数，这里算出所有
 * 坐标/多边形/孔位/过孔阵列，再由 she-mcp 的高层工具经网关一次性落图。
 *
 * 覆盖：
 *   - boardOutline(shape)         常见板框：rect/rounded/circle/obround/86型盒/poly
 *   - mountingHolePattern()       机械孔阵列：四角/单排/圆周/86盒标准两孔
 *   - insetPolygon()              内缩多边形（铺铜边界=板框内缩 clearance）
 *   - viaGrid()                   过孔阵列（GND 缝合/铺铜打孔）
 *   - edgePositions()             沿板边等距排布（连接器贴边）
 *   - arrangeGrid()               器件网格排布（PCB/原理图通用网格）
 *
 * 单位 mm 量级，原点默认板框左下角=(0,0)，由高层工具按真实坐标平移/标定。
 * 曲线(圆/圆角)用足够密的折线近似——稳健、与板框/自动布线器兼容、无需依赖不确定的弧段语法。
 */

export interface Pt { x: number; y: number; }
export interface Hole { ref?: string; x: number; y: number; d: number; }

export interface OutlineResult {
  shape: string;
  bbox: { w: number; h: number };
  vertices: Pt[];                 // 闭合多边形顶点（逆时针），不重复首点
  sourceArray: (string | number)[]; // 给 eda.pcb_MathPolygon.createPolygon 的最佳猜测
  rectFast: boolean;              // 是否可用原生矩形快捷('R')
}

const TAU = Math.PI * 2;
function r2(n: number): number { return Math.round(n * 1000) / 1000; }
function vts(vs: Pt[]): Pt[] { return vs.map((p) => ({ x: r2(p.x), y: r2(p.y) })); }

/** 折线源数组（顶点 → ['L', x0,y0, x1,y1, ...]）。TODO(verify-live): 自由多边形段标识符以实测为准。 */
function polySource(vs: Pt[]): (string | number)[] {
  const a: (string | number)[] = ["L"];
  for (const p of vs) { a.push(r2(p.x), r2(p.y)); }
  return a;
}

/**
 * 生成常见板框。核心参数：
 *   rect:    { w, h }
 *   rounded: { w, h, r }                圆角矩形
 *   circle:  { d }                       圆
 *   obround: { w, h }                    胶囊/长圆（两端半圆）
 *   box86:   {}                          中国 86 型墙盒面板（86×86，圆角 ~5）
 *   poly:    { points: [[x,y],...] }     自定义多边形
 */
export function boardOutline(shape: string, p: any = {}): OutlineResult {
  const seg = Math.max(8, p.segments ?? 48); // 曲线近似分段
  switch ((shape || "rect").toLowerCase()) {
    case "rect": {
      const w = num(p.w, 40), h = num(p.h, 30);
      const vertices = vts([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }]);
      return { shape: "rect", bbox: { w, h }, vertices, sourceArray: ["R", 0, h, w, h, 0, 0], rectFast: true };
    }
    case "rounded": {
      const w = num(p.w, 40), h = num(p.h, 30); let r = num(p.r, 4);
      r = Math.min(r, w / 2, h / 2);
      const k = Math.max(3, Math.round(seg / 4));
      const vertices: Pt[] = [];
      const corners = [
        { cx: w - r, cy: r, a0: -Math.PI / 2, a1: 0 },      // 右下
        { cx: w - r, cy: h - r, a0: 0, a1: Math.PI / 2 },   // 右上
        { cx: r, cy: h - r, a0: Math.PI / 2, a1: Math.PI }, // 左上
        { cx: r, cy: r, a0: Math.PI, a1: 1.5 * Math.PI },   // 左下
      ];
      for (const c of corners) for (let i = 0; i <= k; i++) {
        const a = c.a0 + (c.a1 - c.a0) * (i / k);
        vertices.push({ x: c.cx + r * Math.cos(a), y: c.cy + r * Math.sin(a) });
      }
      const v = vts(vertices);
      return { shape: "rounded", bbox: { w, h }, vertices: v, sourceArray: polySource(v), rectFast: false };
    }
    case "circle": {
      const d = num(p.d, 40), r = d / 2;
      const vertices: Pt[] = [];
      for (let i = 0; i < seg; i++) { const a = (i / seg) * TAU; vertices.push({ x: r + r * Math.cos(a), y: r + r * Math.sin(a) }); }
      const v = vts(vertices);
      return { shape: "circle", bbox: { w: d, h: d }, vertices: v, sourceArray: polySource(v), rectFast: false };
    }
    case "obround":
    case "capsule": {
      const w = num(p.w, 50), h = num(p.h, 20), r = Math.min(h / 2, w / 2);
      const k = Math.max(4, Math.round(seg / 2));
      const vertices: Pt[] = [];
      // 右半圆
      for (let i = 0; i <= k; i++) { const a = -Math.PI / 2 + Math.PI * (i / k); vertices.push({ x: (w - r) + r * Math.cos(a), y: r + r * Math.sin(a) }); }
      // 左半圆
      for (let i = 0; i <= k; i++) { const a = Math.PI / 2 + Math.PI * (i / k); vertices.push({ x: r + r * Math.cos(a), y: r + r * Math.sin(a) }); }
      const v = vts(vertices);
      return { shape: "obround", bbox: { w, h }, vertices: v, sourceArray: polySource(v), rectFast: false };
    }
    case "box86":
    case "86": {
      // 中国 86 型面板：86×86，圆角约 5。其余同 rounded。机械孔由 mountingHolePattern('box86') 给。
      const o = boardOutline("rounded", { w: 86, h: 86, r: 5, segments: seg });
      return { ...o, shape: "box86" };
    }
    case "poly": {
      const pts: Pt[] = (p.points || []).map((q: number[]) => ({ x: q[0], y: q[1] }));
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
      const v = vts(pts);
      return { shape: "poly", bbox: { w, h }, vertices: v, sourceArray: polySource(v), rectFast: false };
    }
    default:
      return boardOutline("rect", p);
  }
}

/**
 * 机械孔阵列。pattern：
 *   corners: 四角内缩 margin，孔径 d
 *   row:     沿底边 count 个等距
 *   circle:  bolt circle，count 个，半径 radius，圆心(cx,cy)
 *   box86:   86 盒标准两孔（竖直间距 60.3，孔径默认 4）
 */
export function mountingHolePattern(bbox: { w: number; h: number }, opts: any = {}): Hole[] {
  const pattern = (opts.pattern || "corners").toLowerCase();
  const d = num(opts.d, 3.2), margin = num(opts.margin, 4);
  if (pattern === "box86") {
    const cx = bbox.w / 2, cy = bbox.h / 2, half = num(opts.spacing, 60.3) / 2, hd = num(opts.d, 4);
    return [
      { ref: "MH1", x: r2(cx), y: r2(cy + half), d: hd },
      { ref: "MH2", x: r2(cx), y: r2(cy - half), d: hd },
    ];
  }
  if (pattern === "row") {
    const n = Math.max(1, opts.count ?? 4), y = margin, holes: Hole[] = [];
    for (let i = 0; i < n; i++) { const x = margin + (bbox.w - 2 * margin) * (n === 1 ? 0.5 : i / (n - 1)); holes.push({ ref: `MH${i + 1}`, x: r2(x), y: r2(y), d }); }
    return holes;
  }
  if (pattern === "circle") {
    const n = Math.max(1, opts.count ?? 6), R = num(opts.radius, Math.min(bbox.w, bbox.h) / 2 - margin);
    const cx = num(opts.cx, bbox.w / 2), cy = num(opts.cy, bbox.h / 2), holes: Hole[] = [];
    for (let i = 0; i < n; i++) { const a = (i / n) * TAU; holes.push({ ref: `MH${i + 1}`, x: r2(cx + R * Math.cos(a)), y: r2(cy + R * Math.sin(a)), d }); }
    return holes;
  }
  // corners
  return [
    { ref: "MH1", x: r2(margin), y: r2(margin), d },
    { ref: "MH2", x: r2(bbox.w - margin), y: r2(margin), d },
    { ref: "MH3", x: r2(bbox.w - margin), y: r2(bbox.h - margin), d },
    { ref: "MH4", x: r2(margin), y: r2(bbox.h - margin), d },
  ];
}

/** 轴对齐 bbox 的内缩矩形顶点（铺铜边界最常用）。 */
export function insetRect(bbox: { w: number; h: number }, inset: number): Pt[] {
  const i = Math.max(0, inset);
  return vts([{ x: i, y: i }, { x: bbox.w - i, y: i }, { x: bbox.w - i, y: bbox.h - i }, { x: i, y: bbox.h - i }]);
}

/** 凸多边形按质心缩放近似内缩（concave 不保证，复杂板框请直接传内缩多边形）。 */
export function insetPolygon(vertices: Pt[], inset: number): Pt[] {
  const cx = avg(vertices.map((p) => p.x)), cy = avg(vertices.map((p) => p.y));
  // 估计平均半径，换算缩放比
  const rad = avg(vertices.map((p) => Math.hypot(p.x - cx, p.y - cy)));
  const k = rad <= 0 ? 1 : Math.max(0, (rad - inset) / rad);
  return vts(vertices.map((p) => ({ x: cx + (p.x - cx) * k, y: cy + (p.y - cy) * k })));
}

/** 过孔阵列：在 bbox 内按 pitch 网格布点（GND 缝合/铺铜打孔）。可传 keepouts 跳过。 */
export function viaGrid(bbox: { w: number; h: number }, opts: any = {}): Pt[] {
  const pitch = num(opts.pitch, 5), margin = num(opts.margin, 2);
  const keepouts: { x: number; y: number; w: number; h: number }[] = opts.keepouts || [];
  const pts: Pt[] = [];
  for (let y = margin; y <= bbox.h - margin + 1e-6; y += pitch) {
    for (let x = margin; x <= bbox.w - margin + 1e-6; x += pitch) {
      if (keepouts.some((k) => x >= k.x && x <= k.x + k.w && y >= k.y && y <= k.y + k.h)) continue;
      pts.push({ x: r2(x), y: r2(y) });
    }
  }
  return pts;
}

/** 沿某条板边等距排布 count 个点（连接器贴边）。edge: top|bottom|left|right。 */
export function edgePositions(bbox: { w: number; h: number }, edge: string, count: number, margin = 5): Pt[] {
  const n = Math.max(1, count), pts: Pt[] = [];
  const frac = (i: number) => (n === 1 ? 0.5 : i / (n - 1));
  for (let i = 0; i < n; i++) {
    const t = margin + (((edge === "top" || edge === "bottom") ? bbox.w : bbox.h) - 2 * margin) * frac(i);
    if (edge === "top") pts.push({ x: r2(t), y: r2(bbox.h - margin) });
    else if (edge === "bottom") pts.push({ x: r2(t), y: r2(margin) });
    else if (edge === "left") pts.push({ x: r2(margin), y: r2(t) });
    else pts.push({ x: r2(bbox.w - margin), y: r2(t) });
  }
  return pts;
}

/** 通用网格排布：把 items 放进 area 网格，返回每项坐标（PCB 粗摆/原理图通用）。 */
export function arrangeGrid(count: number, area: { x: number; y: number; w: number; h: number }, cell: { w: number; h: number }, gap = 4): Pt[] {
  const stepX = cell.w + gap, stepY = cell.h + gap;
  const cols = Math.max(1, Math.floor((area.w + gap) / stepX));
  const pts: Pt[] = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols, r = Math.floor(i / cols);
    pts.push({ x: r2(area.x + c * stepX + cell.w / 2), y: r2(area.y + r * stepY + cell.h / 2) });
  }
  return pts;
}

function num(v: any, d: number): number { return typeof v === "number" && isFinite(v) ? v : d; }
function avg(a: number[]): number { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0; }

export function geometryInfo() {
  return {
    shapes: ["rect", "rounded", "circle", "obround", "box86", "poly"],
    holePatterns: ["corners", "row", "circle", "box86"],
    helpers: ["insetRect", "insetPolygon", "viaGrid", "edgePositions", "arrangeGrid"],
  };
}
