/**
 * SHE 网关 · WebSocket 客户端（协议服务端角色）+ 稳健自动重连
 * --------------------------------------------------------------------------
 * 官方 SYS_WebSocket（客户端语义，仅 close/register/send，**无 onClose/onError**）：
 *   register(id, serviceUri, receiveMessageCallFn?, connectedCallFn?, protocols?): void
 *     - receiveMessageCallFn: (event: MessageEvent<any>) => void   // event.data 是消息
 *     - connectedCallFn:      () => void                            // 连接建立时
 *   ★官方告诫★：「不要尝试相同 ID 不同参数的连接……若该 ID 已有活跃连接，参数变更不会生效」。
 *
 * ★ 之前的重连 bug（已修）★
 *   旧实现用**同一个 WS id** close 后立刻 register；close 异步，旧连接仍活时对同 id 的
 *   register 变成空操作 → "老连接还在、新的建不了"；又用 onConnected 判活 → 每 3s 空重注册
 *   → "不断重连"。这是策略问题，被 SYS_WebSocket 的同 id 语义放大。
 *
 * ★ 现在的稳健策略 ★
 *   1) **每次重连用全新 WS id**（she-gw-1/2/…），并先 close 旧 id → 绕开"同 id 空操作"。
 *   2) **判活=收到任意消息**（含 she-mcp 每 ~10s 的 __ping__）：onMessage 刷新 lastSeen。
 *      25s 窗口内有消息就**绝不重连**（不再依赖 onConnected）。
 *   3) 只有真静默(>25s)或从未连上时才换新 id 重拨，且每次重拨有 ATTEMPT_INTERVAL 节流。
 *
 *   register/send/close 需启用扩展**外部交互权限**，否则 throw（extension.json 已声明）。
 */

import { CTRL, GwRequest, GwResponse } from "./protocol";
import { HANDLERS, classifyRootCause } from "./handlers";

declare const eda: any;

const HOST = "127.0.0.1";
const DEFAULT_PORT = 8766;
const DEFAULT_PATH = "/she";

const WATCHDOG_MS = 2_000;        // 看门狗检查周期
const ALIVE_MS = 25_000;          // 收到任意消息后判活的时长（>2× she-mcp 的 10s ping）
const ATTEMPT_INTERVAL_MS = 6_000; // 未活时换新 id 重拨的最小间隔（给上次拨号留足建立时间）

export interface GatewayOptions {
  port?: number;
  path?: string;
  token?: string;
  allowEval?: boolean;
}

interface GatewayState {
  port: number;
  path: string;
  token: string;
  allowEval: boolean;
  inflight: Map<string, { cancelled: boolean }>;
  running: boolean;       // 用户意图：网关应保持开启
  connected: boolean;     // 最近是否收到过消息（活）
  lastSeen: number;       // 最近收到任意消息的时间（0=从未）
  lastAttempt: number;    // 最近一次 register 拨号时间
  idSeq: number;          // WS id 递增序号
  wsId: string;           // 当前 WS id
  staleIds: string[];     // 待关闭的旧 id（best-effort 关闭）
  watchdog: any;
  helloShown: boolean;
}

let state: GatewayState | null = null;

/* ------------------------------ 小工具 ------------------------------ */
function toast(text: string): void {
  try { eda.sys_Message?.showToastMessage?.(text); } catch { /* ignore */ }
}

/** 本地日志环（供调试/eval 查看）。 */
const LOG_RING: Array<{ t: string; level: string; msg: string; data?: any }> = [];
/**
 * 统一日志：①本地环 ②写编辑器日志(eda.sys_Log) ③经 __log__ 帧上报 she-mcp。
 * 让 Codex 能用 jlceda_logs 看到 JLCEDA(eda 上下文) 这边在干什么。绝不抛、绝不影响主流程。
 */
function glog(level: "debug" | "info" | "warn" | "error", msg: string, data?: any): void {
  const e = { t: new Date().toISOString(), level, msg, data };
  try { LOG_RING.push(e); if (LOG_RING.length > 300) LOG_RING.shift(); } catch { /* ignore */ }
  try { eda.sys_Log?.add?.(`[SHE:${level}] ${msg}`); } catch { /* ignore */ }
  // 上报给 she-mcp（连上才送得出；送不出就只留在本地环 + 编辑器日志）。
  // 单独 try/catch，且**不**走 rawSend（rawSend 失败会标记 disconnected，日志发送失败不应影响连接判定）。
  const s = state;
  if (s && s.wsId) {
    try { eda.sys_WebSocket.send(s.wsId, JSON.stringify({ id: `log-${Date.now()}`, op: CTRL.LOG, params: e })); } catch { /* ignore */ }
  }
}
export function getLogRing(): Array<{ t: string; level: string; msg: string; data?: any }> { return LOG_RING.slice(); }

/** 把回读压成小摘要（数组只记长度、对象只记键），避免把大数据塞进日志/__log__ 帧。 */
function rbSummary(rb: any): any {
  if (rb == null || typeof rb !== "object") return rb;
  const out: any = {};
  for (const k of Object.keys(rb)) {
    const v = rb[k];
    if (Array.isArray(v)) out[k] = `[${v.length}]`;
    else if (v && typeof v === "object") out[k] = "{…}";
    else if (typeof v === "string" && v.length > 60) out[k] = v.slice(0, 60) + "…";
    else out[k] = v;
  }
  return out;
}
function serviceUri(): string {
  const s = state;
  return `ws://${HOST}:${s?.port ?? DEFAULT_PORT}${s?.path ?? DEFAULT_PATH}`;
}
function closeId(id: string): void {
  try { eda.sys_WebSocket.close(id, 1000, "she gateway recycle"); } catch { /* ignore */ }
}

/* ------------------------------ 发送 ------------------------------ */
function rawSend(data: string): void {
  const s = state;
  if (!s) return;
  try {
    eda.sys_WebSocket.send(s.wsId, data);
  } catch (err) {
    s.connected = false; // 发送失败 → 标记未活，让看门狗换新 id 重拨
    eda.sys_Log?.add?.(`[SHE] send 失败(将重连): ${String(err)}`);
  }
}
function sendResponse(resp: GwResponse): void {
  rawSend(JSON.stringify(resp));
}

/* ------------------------------ 单条请求处理（并发） ------------------------------ */
function handleRequest(req: GwRequest): void {
  const s = state;
  if (!s) return;
  const { id, op } = req;

  if (op === CTRL.PING) {
    sendResponse({ id, ok: true, result: CTRL.PONG });
    return;
  }
  if (op === CTRL.CANCEL) {
    const target = (req.params as any)?.target as string | undefined;
    if (target && s.inflight.has(target)) s.inflight.get(target)!.cancelled = true;
    sendResponse({ id, ok: true, result: { cancelled: target } });
    return;
  }
  if (s.token && req.token !== s.token) {
    sendResponse({ id, ok: false, error: "bad token", rootcause: "bridge" });
    return;
  }
  const handler = HANDLERS[op];
  if (!handler) {
    glog("warn", `未知 op: ${op}`, { id });
    sendResponse({ id, ok: false, error: `unknown op: ${op}`, rootcause: "bridge" });
    return;
  }

  const entry = { cancelled: false };
  s.inflight.set(id, entry);
  const params: any = { ...(req.params || {}) };
  if (op === "eval") params.allowEval = s.allowEval && params.allowEval === true;

  const startedAt = Date.now();
  glog("debug", `op▶ ${op}`, { id });
  Promise.resolve()
    .then(() => handler(params))
    .then(({ result, readback }) => {
      s.inflight.delete(id);
      if (entry.cancelled) { glog("debug", `op⊘ ${op}(已取消)`, { id }); return; }
      // 日志只记 op 名+耗时(+回读条数摘要)，**不转发大体积 readback**，避免日志洪峰。
      glog("debug", `op✓ ${op}`, { id, ms: Date.now() - startedAt, rb: rbSummary(readback) });
      sendResponse({ id, ok: true, result, readback });
    })
    .catch((err: any) => {
      s.inflight.delete(id);
      if (entry.cancelled) return;
      glog("warn", `op✗ ${op}: ${String(err?.message ?? err)}`, { id, ms: Date.now() - startedAt });
      sendResponse({ id, ok: false, error: String(err?.message ?? err), rootcause: classifyRootCause(op) });
    });
}

/* ------------------------------ 回调 ------------------------------ */
function onMessage(event: { data: any }): void {
  const s = state;
  if (s) { s.lastSeen = Date.now(); s.connected = true; } // ★ 任意消息=活
  let req: GwRequest;
  try {
    const text = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
    req = JSON.parse(text) as GwRequest;
  } catch (err) {
    eda.sys_Log?.add?.(`[SHE] 收到非法 JSON: ${String(err)}`);
    return;
  }
  if (!req || typeof req.id !== "string" || typeof req.op !== "string") return;
  handleRequest(req);
}

function onConnected(): void {
  const s = state;
  if (!s) return;
  s.lastSeen = Date.now();
  s.connected = true;
  if (!s.helloShown) {
    s.helloShown = true;
    toast(`SHE 网关已连上 she-mcp ${serviceUri()}`);
  }
  glog("info", "已连上 she-mcp", { uri: serviceUri(), wsId: s.wsId });
  sendResponse({
    id: CTRL.HELLO, ok: true,
    result: { version: "0.3.0", host: HOST, port: s.port, path: s.path, ops: Object.keys(HANDLERS), allowEval: s.allowEval },
  });
}

/* ------------------------------ 重连（全新 id，绝不复用同 id） ------------------------------ */
function doRegister(): void {
  const s = state;
  if (!s) return;
  // 关闭旧的 current + 历史 stale id（best-effort，可能异步生效）
  if (s.wsId) s.staleIds.push(s.wsId);
  for (const id of s.staleIds) closeId(id);
  s.staleIds = s.staleIds.slice(-4); // 只保留最近几个，避免无限增长
  const newId = `she-gw-${++s.idSeq}`;
  s.wsId = newId;
  s.lastAttempt = Date.now();
  glog("info", "重拨 she-mcp(新 WS id)", { wsId: newId, uri: serviceUri() });
  try {
    eda.sys_WebSocket.register(newId, serviceUri(), onMessage, onConnected);
  } catch (err) {
    // 权限缺失/she-mcp 未起都会到这；看门狗按节流继续换新 id 重试。
    glog("warn", `register 失败(将重试): ${String(err)}`, { wsId: newId });
  }
}

function tick(): void {
  const s = state;
  if (!s || !s.running) return;
  const now = Date.now();
  const alive = s.lastSeen > 0 && now - s.lastSeen < ALIVE_MS;
  if (alive) return; // 活着就什么都不做（关键：不 churn）
  if (now - s.lastAttempt > ATTEMPT_INTERVAL_MS) {
    s.connected = false;
    doRegister(); // 真静默/从未连上 → 换全新 id 重拨
  }
}

/* ------------------------------ 生命周期 ------------------------------ */
export function isRunning(): boolean { return !!state?.running; }
export function isConnected(): boolean {
  const s = state;
  return !!s && s.lastSeen > 0 && Date.now() - s.lastSeen < ALIVE_MS;
}
export function getEndpoint(): string { return serviceUri(); }

export function start(port: number = DEFAULT_PORT, path: string = DEFAULT_PATH, opts: GatewayOptions = {}): string {
  if (state?.running) return getEndpoint();
  state = {
    port: opts.port ?? port,
    path: opts.path ?? path,
    token: opts.token ?? "",
    allowEval: opts.allowEval ?? false,
    inflight: new Map(),
    running: true,
    connected: false,
    lastSeen: 0,
    lastAttempt: 0,
    idSeq: 0,
    wsId: "",
    staleIds: [],
    watchdog: null,
    helloShown: false,
  };
  glog("info", "网关启动", { port: state.port, path: state.path, allowEval: state.allowEval });
  doRegister(); // 立即拨一次
  try {
    state.watchdog = setInterval(tick, WATCHDOG_MS);
  } catch (err) {
    glog("error", `setInterval 失败，自动重连不可用: ${String(err)}`);
  }
  return getEndpoint();
}

export function stop(): void {
  const s = state;
  if (!s) return;
  glog("info", "网关停止");
  if (s.watchdog) { try { clearInterval(s.watchdog); } catch { /* ignore */ } s.watchdog = null; }
  for (const [id, entry] of s.inflight) {
    entry.cancelled = true;
    try { sendResponse({ id, ok: false, error: "gateway stopped", rootcause: "bridge" }); } catch { /* ignore */ }
  }
  s.inflight.clear();
  // 关闭所有 id（current + stale）
  if (s.wsId) s.staleIds.push(s.wsId);
  for (const id of s.staleIds) closeId(id);
  s.running = false;
  s.connected = false;
  state = null;
}

export { handleRequest, onMessage };
