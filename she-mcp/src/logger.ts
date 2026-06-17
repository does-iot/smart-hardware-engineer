/**
 * logger —— she-mcp 统一日志（环形内存 + 落盘文件）。
 * --------------------------------------------------------------------------
 * 目的：Codex/模型可以**读日志了解 JLCEDA 那边在干什么**。
 *  - 来源 source：
 *      'mcp'  she-mcp 自身（连接/请求/超时/重连）
 *      'eda'  扩展网关经 `__log__` 帧上报的、跑在 JLCEDA(eda 上下文) 里的运行情况
 *      'tool' MCP 工具层（可选）
 *  - 落盘：~/.codex/smart-hardware-engineer/she-gateway.log（与 part_cache 同目录）。
 *    超过上限自动截断尾部保留最近内容；写盘失败不致命（仍有内存环）。
 *  - 内存环：最近 N 条，供 `jlceda_logs` 即时返回（永不阻塞、不打网关）。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogSource = "mcp" | "eda" | "tool";

export interface LogEntry {
  t: string;        // ISO 时间
  level: LogLevel;
  source: LogSource;
  msg: string;
  data?: unknown;
}

const LOG_DIR = path.join(os.homedir(), ".codex", "smart-hardware-engineer");
const LOG_FILE = path.join(LOG_DIR, "she-gateway.log");
const RING_MAX = 800;            // 内存最多保留条数
const FILE_MAX_BYTES = 2_000_000; // 文件超过 ~2MB 截断保留尾部

const ring: LogEntry[] = [];
let fileOk = true;

/** 写一条日志（内存 + 落盘）。绝不抛。 */
export function log(level: LogLevel, source: LogSource, msg: string, data?: unknown): void {
  const e: LogEntry = { t: new Date().toISOString(), level, source, msg };
  if (data !== undefined) e.data = safeData(data);
  ring.push(e);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  appendFile(e);
}

export const logger = {
  debug: (s: LogSource, m: string, d?: unknown) => log("debug", s, m, d),
  info: (s: LogSource, m: string, d?: unknown) => log("info", s, m, d),
  warn: (s: LogSource, m: string, d?: unknown) => log("warn", s, m, d),
  error: (s: LogSource, m: string, d?: unknown) => log("error", s, m, d),
};

/** 接收扩展经 `__log__` 帧上报的日志（source 固定 'eda'）。 */
export function ingestRemote(params: any): void {
  const level: LogLevel = ["debug", "info", "warn", "error"].includes(params?.level) ? params.level : "info";
  const msg = typeof params?.msg === "string" ? params.msg : JSON.stringify(params ?? {});
  const e: LogEntry = { t: typeof params?.t === "string" ? params.t : new Date().toISOString(), level, source: "eda", msg };
  if (params?.data !== undefined) e.data = safeData(params.data);
  ring.push(e);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  appendFile(e);
}

/** 取最近日志（内存环），可按 level/source/子串/数量过滤。供 jlceda_logs。 */
export function tail(opts: { limit?: number; level?: LogLevel; source?: LogSource; contains?: string } = {}): LogEntry[] {
  const order: LogLevel[] = ["debug", "info", "warn", "error"];
  const minIdx = opts.level ? order.indexOf(opts.level) : 0;
  let out = ring.filter((e) => {
    if (order.indexOf(e.level) < minIdx) return false;
    if (opts.source && e.source !== opts.source) return false;
    if (opts.contains && !(`${e.msg} ${JSON.stringify(e.data ?? "")}`.toLowerCase().includes(opts.contains.toLowerCase()))) return false;
    return true;
  });
  const n = Math.max(1, Math.min(opts.limit ?? 100, RING_MAX));
  if (out.length > n) out = out.slice(out.length - n);
  return out;
}

export function logFilePath(): string { return LOG_FILE; }
export function ringSize(): number { return ring.length; }

/* ------------------------------- 内部（异步缓冲写盘，热路径零同步 I/O） ------------------------------- *
 * 关键：之前每条日志都 appendFileSync，在"刚重连+并发多工具"的日志洪峰下会**同步阻塞事件循环**，
 * 拖累心跳与 stdio 读写。改为：入队 → 250ms 合并 → 异步 fs.promises.appendFile。
 * jlceda_logs 读的是内存环(同步、永远最新)，所以文件异步滞后不影响即时排障。
 */
let dirReady = false;
let flushing = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const pendingLines: string[] = [];

function appendFile(e: LogEntry): void {
  if (!fileOk) return;
  pendingLines.push(JSON.stringify(e));
  if (pendingLines.length > 5000) pendingLines.splice(0, pendingLines.length - 5000); // 防爆内存
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer || flushing) return;
  flushTimer = setTimeout(() => { flushTimer = null; void flush(); }, 250);
  if (flushTimer && "unref" in flushTimer) (flushTimer as unknown as { unref: () => void }).unref();
}

async function flush(): Promise<void> {
  if (flushing || !fileOk || pendingLines.length === 0) return;
  flushing = true;
  const data = pendingLines.join("\n") + "\n";
  pendingLines.length = 0;
  try {
    if (!dirReady) { await fs.promises.mkdir(LOG_DIR, { recursive: true }); dirReady = true; }
    await fs.promises.appendFile(LOG_FILE, data);
    const st = await fs.promises.stat(LOG_FILE);
    if (st.size > FILE_MAX_BYTES) {
      const buf = await fs.promises.readFile(LOG_FILE);
      await fs.promises.writeFile(LOG_FILE, buf.subarray(buf.length - Math.floor(FILE_MAX_BYTES / 2)));
    }
  } catch {
    fileOk = false; // 一次失败后不再尝试，避免刷屏（内存环仍可用）
  } finally {
    flushing = false;
    if (pendingLines.length) scheduleFlush();
  }
}

function safeData(d: unknown): unknown {
  try {
    const s = JSON.stringify(d);
    if (s && s.length > 4000) return s.slice(0, 4000) + "…(truncated)";
    return d;
  } catch {
    return String(d);
  }
}
