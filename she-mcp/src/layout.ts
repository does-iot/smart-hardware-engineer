/**
 * 原理图自动布局规划器（纯本地计算，零 token）
 * --------------------------------------------------------------------------
 * 目标：解决"部件与图框重叠 / 跑到图框外 / 杂乱不易读"。
 * 思路（业界通行做法：按信号流的功能分区 + 网格摆放 + 溢出分页）：
 *   1) 图纸预设 → 可用区(usableRect) = 图纸去边距，再扣掉标题块/图框 keepout；
 *   2) 把可用区按**功能分区**(电源→主控→模拟→RF→接口)切成若干 zone；
 *   3) 按器件**角色**(role)归入对应 zone；
 *   4) 每个 zone 内**网格摆放**，cell 间留 gap → 天然不重叠、不越界；
 *   5) zone 满了就**溢出到下一页**(同模板)，自动分页。
 *
 * 这是纯函数：输入器件列表+图纸,输出每个器件的 {page,x,y,rotation,zone}。
 * she-mcp 的 jlceda_sch_autoPlace 调它算坐标,再经网关落图——模型只给核心参数。
 *
 * 参考：KiCad parts-placer(成组保形)、按数据流的块放置(VLSI)；本实现用确定性分区+网格,
 * 可复现、零随机、零 token。坐标单位/原点按 JLCEDA 实际图纸标定(见 pageRect 覆盖)。
 */

export interface Rect { x: number; y: number; w: number; h: number; }

export interface CompIn {
  refdes: string;
  role?: string;     // 见 ROLE_ZONE；缺省按 refdes 前缀猜
  w?: number;        // 可选：自定义 cell 宽
  h?: number;        // 可选：自定义 cell 高
  primitiveId?: string; // 已存在器件→重排(move)；否则新建
  searchItem?: unknown; // 新建用的完整库搜索项（由调用方带入）
}

export interface PlanOptions {
  sheet?: string;             // "A4"|"A3"|"A2"|"A1"|"A0"，默认 A4
  orientation?: "landscape" | "portrait";
  pageRect?: Rect;            // 覆盖真实图纸边界（来自实时回读时传入，最准）
  keepouts?: Rect[];          // 额外 keepout（标题块/明细表等）；不传用预设
  margin?: number;            // 内边距，默认 12
  gap?: number;               // cell 间距，默认 6
  zonesOrder?: string[];      // 自定义 zone 左→右顺序
  defaultCell?: { w: number; h: number };
}

export interface Placement {
  refdes: string; role: string; zone: string; page: number;
  x: number; y: number; rotation: number;
  primitiveId?: string; searchItem?: unknown;
}

export interface PlanPage { page: number; sheet: string; pageRect: Rect; usableRect: Rect; keepouts: Rect[]; zones: Record<string, Rect>; }
export interface Plan {
  pages: PlanPage[];
  placements: Placement[];
  summary: { total: number; pages: number; byZone: Record<string, number>; unplaced: string[] };
}

/* ----------------------- 图纸预设（单位约定为 mm 量级，可被 pageRect 覆盖/标定）----------------------- */
const SHEETS: Record<string, { w: number; h: number }> = {
  A4: { w: 297, h: 210 }, A3: { w: 420, h: 297 }, A2: { w: 594, h: 420 },
  A1: { w: 841, h: 594 }, A0: { w: 1189, h: 841 },
};

/* 角色 → 功能分区。键尽量覆盖常见同义词；未命中 → misc。 */
const ROLE_ZONE: Record<string, string> = {
  // core（主控/时钟/调试，居中）
  mcu: "core", soc: "core", fpga: "core", cpu: "core", mpu: "core", dsp: "core",
  clock: "core", crystal: "core", oscillator: "core", osc: "core", xtal: "core",
  debug: "core", swd: "core", jtag: "core", boot: "core", reset: "core", memory: "core", flash: "core",
  // power（电源进/保护/稳压，左）
  power: "power", vreg: "power", regulator: "power", ldo: "power", buck: "power", boost: "power",
  dcdc: "power", pmic: "power", battery: "power", charger: "power", protection: "power",
  tvs: "power", fuse: "power", ferrite: "power", inductor: "power",
  // analog（模拟/传感前端）
  analog: "analog", opamp: "analog", adc: "analog", dac: "analog", sensor: "analog",
  afe: "analog", amplifier: "analog", filter: "analog", reference: "analog", comparator: "analog",
  // rf
  rf: "rf", antenna: "rf", balun: "rf", rfmatch: "rf", wifi: "rf", ble: "rf", bt: "rf",
  lora: "rf", gps: "rf", nfc: "rf", zigbee: "rf",
  // io（连接器/接口/人机，右）
  connector: "io", conn: "io", header: "io", usb: "io", jack: "io", terminal: "io",
  io: "io", gpio: "io", led: "io", button: "io", "switch": "io", relay: "io", display: "io", touch: "io",
  // misc（无源/其它）
  passive: "misc", res: "misc", cap: "misc", resistor: "misc", capacitor: "misc",
  diode: "misc", transistor: "misc", mosfet: "misc", decoupling: "core",
};

/* 角色 → 默认 cell 尺寸（大件占大格）。 */
const ROLE_CELL: Record<string, { w: number; h: number }> = {
  core: { w: 52, h: 52 }, power: { w: 34, h: 30 }, analog: { w: 36, h: 34 },
  rf: { w: 34, h: 30 }, io: { w: 26, h: 40 }, misc: { w: 14, h: 20 },
};

/* zone 在可用区里的相对位置模板（信号流：电源左→主控中→模拟/RF 中右→接口右；无源走底部整条带）。
 * 关键：六个 zone **互不重叠地铺满**可用区，故天然不会跨区碰撞；misc 底带右下角会被标题块 keepout 自动裁掉。 */
const ZONE_TEMPLATE: Record<string, { x0: number; x1: number; y0: number; y1: number }> = {
  power:  { x0: 0.00, x1: 0.20, y0: 0.00, y1: 0.62 },
  core:   { x0: 0.20, x1: 0.60, y0: 0.00, y1: 0.62 },
  analog: { x0: 0.60, x1: 0.82, y0: 0.00, y1: 0.34 },
  rf:     { x0: 0.60, x1: 0.82, y0: 0.34, y1: 0.62 },
  io:     { x0: 0.82, x1: 1.00, y0: 0.00, y1: 0.62 },
  misc:   { x0: 0.00, x1: 1.00, y0: 0.62, y1: 1.00 }, // 无源全宽底带；右下角标题块由 keepout 裁掉
};
const DEFAULT_ZONE_ORDER = ["power", "core", "analog", "rf", "io", "misc"];

function guessRole(refdes: string, role?: string): string {
  if (role && ROLE_ZONE[role.toLowerCase()]) return role.toLowerCase();
  if (role) return role.toLowerCase();
  const p = (refdes.match(/^[A-Za-z]+/)?.[0] || "").toUpperCase();
  const byPrefix: Record<string, string> = {
    U: "mcu", IC: "mcu", Q: "mosfet", D: "diode", R: "res", C: "cap", L: "inductor",
    J: "connector", P: "connector", CN: "connector", SW: "switch", K: "relay",
    Y: "crystal", X: "crystal", LED: "led", BT: "battery", F: "fuse", FB: "ferrite",
    ANT: "rf", RF: "rf",
  };
  return byPrefix[p] || "passive";
}
function zoneOf(role: string): string { return ROLE_ZONE[role] || "misc"; }

function rectsIntersect(a: Rect, b: Rect): boolean {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

/** 默认标题块/图框 keepout：图框边框(细环) + 右下角标题块。按 pageRect 比例给，标定用。 */
function defaultKeepouts(pr: Rect): Rect[] {
  // 右下角标题/明细表（JLCEDA 默认在右下；尺寸保守取一块）。TODO(verify-live): 按真实图框标定。
  const tbW = Math.min(pr.w * 0.42, 170);
  const tbH = Math.min(pr.h * 0.18, 38);
  return [{ x: pr.x + pr.w - tbW, y: pr.y + pr.h - tbH, w: tbW, h: tbH }];
}

/**
 * 主入口：规划布局。纯函数，不调用任何 eda。
 */
export function planLayout(components: CompIn[], options: PlanOptions = {}): Plan {
  const sheetName = (options.sheet || "A4").toUpperCase();
  const base = SHEETS[sheetName] || SHEETS.A4;
  let pw = base.w, ph = base.h;
  if (options.orientation === "portrait" && pw > ph) { const t = pw; pw = ph; ph = t; }
  const pageRect: Rect = options.pageRect || { x: 0, y: 0, w: pw, h: ph };
  const margin = options.margin ?? 12;
  const gap = options.gap ?? 6;
  const usable: Rect = { x: pageRect.x + margin, y: pageRect.y + margin, w: pageRect.w - 2 * margin, h: pageRect.h - 2 * margin };
  const keepouts = (options.keepouts && options.keepouts.length ? options.keepouts : defaultKeepouts(pageRect));

  // zone → 绝对矩形（裁进 usable）
  const order = options.zonesOrder || DEFAULT_ZONE_ORDER;
  function zoneRect(z: string): Rect {
    const t = ZONE_TEMPLATE[z] || ZONE_TEMPLATE.misc;
    return { x: usable.x + t.x0 * usable.w, y: usable.y + t.y0 * usable.h, w: (t.x1 - t.x0) * usable.w, h: (t.y1 - t.y0) * usable.h };
  }

  // 归类：每个 zone 一个待放队列
  const queues: Record<string, CompIn[]> = {};
  for (const z of order) queues[z] = [];
  const byZoneCount: Record<string, number> = {};
  for (const c of components) {
    const role = guessRole(c.refdes, c.role);
    const z = zoneOf(role);
    (queues[z] || (queues[z] = [])).push({ ...c, role } as CompIn);
    byZoneCount[z] = (byZoneCount[z] || 0) + 1;
  }

  // 在某 zone 矩形里生成网格 cell 中心点，跳过与 keepout 相交的格
  function gridCells(zr: Rect, cw: number, ch: number): { x: number; y: number }[] {
    const cells: { x: number; y: number }[] = [];
    const stepX = cw + gap, stepY = ch + gap;
    const cols = Math.max(1, Math.floor((zr.w + gap) / stepX));
    const rows = Math.max(1, Math.floor((zr.h + gap) / stepY));
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const cx = zr.x + col * stepX;
        const cy = zr.y + r * stepY;
        const cellRect: Rect = { x: cx, y: cy, w: cw, h: ch };
        if (keepouts.some((k) => rectsIntersect(cellRect, k))) continue;
        cells.push({ x: cx + cw / 2, y: cy + ch / 2 }); // 中心点放器件
      }
    }
    return cells;
  }

  const placements: Placement[] = [];
  const pages: PlanPage[] = [];
  const defaultCell = options.defaultCell || { w: 24, h: 26 };
  let page = 0;
  const remaining: Record<string, CompIn[]> = {};
  for (const z of Object.keys(queues)) remaining[z] = queues[z].slice();
  const totalToPlace = components.length;

  // 逐页：每页对每个 zone 用其网格填,填满则该 zone 的剩余进入下一页
  let safety = 0;
  while (Object.values(remaining).some((q) => q.length) && safety < 200) {
    safety++;
    page++;
    const zonesAbs: Record<string, Rect> = {};
    let placedThisPage = 0;
    for (const z of order) {
      const q = remaining[z];
      if (!q || !q.length) { zonesAbs[z] = zoneRect(z); continue; }
      const zr = zoneRect(z);
      zonesAbs[z] = zr;
      const cw = ROLE_CELL[z]?.w ?? defaultCell.w;
      const ch = ROLE_CELL[z]?.h ?? defaultCell.h;
      const cells = gridCells(zr, cw, ch);
      let i = 0;
      while (i < cells.length && q.length) {
        const c = q.shift()!;
        const cell = cells[i++];
        placements.push({
          refdes: c.refdes, role: (c.role as string) || guessRole(c.refdes), zone: z, page,
          x: round2(cell.x), y: round2(cell.y), rotation: 0,
          primitiveId: c.primitiveId, searchItem: c.searchItem,
        });
        placedThisPage++;
      }
    }
    pages.push({ page, sheet: sheetName, pageRect, usableRect: usable, keepouts, zones: zonesAbs });
    if (placedThisPage === 0) break; // 无处可放（全被 keepout 占）→ 防死循环
  }

  const unplaced: string[] = [];
  for (const z of Object.keys(remaining)) for (const c of remaining[z]) unplaced.push(c.refdes);

  return {
    pages,
    placements,
    summary: { total: totalToPlace, pages: pages.length, byZone: byZoneCount, unplaced },
  };
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

/** 列出支持的图纸/角色/分区，供工具自描述与调试。 */
export function layoutInfo() {
  return { sheets: Object.keys(SHEETS), zones: DEFAULT_ZONE_ORDER, roles: Object.keys(ROLE_ZONE) };
}
