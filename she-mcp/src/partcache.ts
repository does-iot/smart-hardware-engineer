/**
 * partcache —— 离线优先的选型缓存。
 *
 * 痛点：在线库（lib.search / lib.getByLcsc）是 slow/online lane，慢且偶尔超时。
 * 现成 mcp 的做法是每次放置都重新打在线库 → 一个慢搜索拖垮整条队列（队头阻塞）。
 *
 * 方案：把"解析过一次的完整搜索项(ILIB_DeviceSearchItem)"持久化到本地 JSON。
 * 之后放置元件只读缓存、永不再打在线库 → 放置走 fast lane、确定性、可离线。
 *
 * 文件：~/.codex/smart-hardware-engineer/part_cache.json
 * 结构：{ "<key>": { item: <ILIB_DeviceSearchItem>, savedAt: <ms>, mpn?, lcsc? }, ... }
 * 键：优先 LCSC 编号（如 "C25804"），可选 MPN。同一搜索项可在多个键下索引。
 */

import { promises as fs } from "node:fs";
import * as fssync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** 一条缓存记录。 */
export interface CachedPart {
  /** 完整的 ILIB_DeviceSearchItem（放置时原样回传给网关）。 */
  item: unknown;
  /** 写入时间戳（ms）。 */
  savedAt: number;
  /** 归一化后的 LCSC 编号（若已知）。 */
  lcsc?: string;
  /** 归一化后的 MPN（若已知）。 */
  mpn?: string;
}

type CacheShape = Record<string, CachedPart>;

const CACHE_DIR = path.join(os.homedir(), ".codex", "smart-hardware-engineer");
const CACHE_FILE = path.join(CACHE_DIR, "part_cache.json");

/** 键归一化：大写、去空白；LCSC 统一成 "C<digits>"。 */
export function normalizeKey(raw: string): string {
  const k = String(raw || "").trim().toUpperCase();
  const m = k.match(/^C?(\d{2,})$/); // "25804" / "C25804" → "C25804"
  if (m) return `C${m[1]}`;
  return k;
}

/* --------------------------- 内存层 + 持久化 --------------------------- */

let mem: CacheShape | null = null;

function ensureDirSync(): void {
  try {
    if (!fssync.existsSync(CACHE_DIR)) {
      fssync.mkdirSync(CACHE_DIR, { recursive: true });
    }
  } catch {
    /* best-effort：目录建不出来时仍可纯内存工作 */
  }
}

/** 懒加载磁盘缓存到内存（同步，启动期一次性）。 */
function load(): CacheShape {
  if (mem) return mem;
  ensureDirSync();
  try {
    if (fssync.existsSync(CACHE_FILE)) {
      const raw = fssync.readFileSync(CACHE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      mem = parsed && typeof parsed === "object" ? (parsed as CacheShape) : {};
    } else {
      mem = {};
    }
  } catch {
    // 文件损坏不致命：从空开始（下次写入会覆盖修复）。
    mem = {};
  }
  return mem;
}

/** 原子写盘（先写临时文件再 rename），避免半截 JSON。 */
async function persist(): Promise<void> {
  const data = mem || {};
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    const tmp = `${CACHE_FILE}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tmp, CACHE_FILE);
  } catch {
    // 写盘失败不致命（仍有内存缓存）；下次再试。
    // TODO(verify-live): 若 ~/.codex 不可写，应在启动日志里 warn 一次。
  }
}

/* --------------------------- 公共 API --------------------------- */

/** 取缓存项（命中返回完整记录，未命中返回 undefined）。 */
export function get(key: string): CachedPart | undefined {
  const c = load();
  return c[normalizeKey(key)];
}

/** 是否命中。 */
export function has(key: string): boolean {
  const c = load();
  return Object.prototype.hasOwnProperty.call(c, normalizeKey(key));
}

/**
 * 写入缓存。会自动在 LCSC 与 MPN 两个键下都建立索引（若能从 item 推断）。
 * 返回实际写入的主键。
 */
export function store(key: string, item: unknown, extra?: { mpn?: string; lcsc?: string }): string {
  const c = load();
  const lcsc = extra?.lcsc ?? extractLcsc(item) ?? (looksLikeLcsc(key) ? normalizeKey(key) : undefined);
  const mpn = extra?.mpn ?? extractMpn(item);
  const rec: CachedPart = { item, savedAt: Date.now(), lcsc, mpn };

  const primary = normalizeKey(key);
  c[primary] = rec;
  // 多键索引：同一搜索项也可用 LCSC / MPN 命中。
  if (lcsc) c[normalizeKey(lcsc)] = rec;
  if (mpn) c[normalizeKey(mpn)] = rec;

  void persist();
  return primary;
}

/** 列出所有缓存键（用于诊断 / jlceda_status）。 */
export function list(): string[] {
  const c = load();
  return Object.keys(c);
}

/** 缓存条目数（去重前的键数）。 */
export function size(): number {
  return list().length;
}

/* --------------------------- 启发式字段提取 --------------------------- */

function looksLikeLcsc(key: string): boolean {
  return /^C\d{2,}$/.test(normalizeKey(key));
}

/**
 * 从 ILIB_DeviceSearchItem 里尽力扒出 LCSC 编号。
 * 不同版本字段名不同，逐一尝试常见路径。
 * // TODO(verify-live): 以运行时实际返回的 search-item 字段为准。
 */
function extractLcsc(item: unknown): string | undefined {
  const o = item as Record<string, any> | null;
  if (!o || typeof o !== "object") return undefined;
  const candidates = [
    o.lcsc,
    o.lcscId,
    o.lcscNumber,
    o.supplierPartNo,
    o.supplierId,
    o.attributes?.["Supplier Part"],
    o.attributes?.["LCSC Part"],
    o.attributes?.lcsc,
    o.device?.lcsc,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && /^C?\d{2,}$/.test(cand.trim())) {
      return normalizeKey(cand);
    }
  }
  return undefined;
}

/**
 * 从 search-item 里尽力扒出 MPN（制造商料号）。
 * // TODO(verify-live): 以运行时实际字段为准。
 */
function extractMpn(item: unknown): string | undefined {
  const o = item as Record<string, any> | null;
  if (!o || typeof o !== "object") return undefined;
  const candidates = [
    o.mpn,
    o.manufacturerPartNumber,
    o.partNumber,
    o.attributes?.["Manufacturer Part"],
    o.attributes?.["MPN"],
    o.attributes?.mpn,
    o.device?.mpn,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      return cand.trim().toUpperCase();
    }
  }
  return undefined;
}

/** 缓存文件路径（诊断用）。 */
export function cacheFilePath(): string {
  return CACHE_FILE;
}
