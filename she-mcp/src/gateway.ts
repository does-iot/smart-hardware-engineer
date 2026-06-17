/**
 * Gateway —— she-mcp 侧的 WebSocket **服务端(监听者)**。
 *
 * 为什么是服务端而不是客户端：官方 `SYS_WebSocket` 只能做**客户端**（向外 dial 一个
 * serviceUri，不能 listen）。所以由 **she-mcp 监听** ws://127.0.0.1:8766/she，
 * 由 **JLCEDA 扩展网关 dial 进来**。传输方向(谁监听)与协议方向(谁发请求)无关：
 * 连上之后，仍由 she-mcp 发 GwRequest、扩展回 GwResponse。
 *
 * 这是整个可靠性方案的核心，解决现成 jlceda-mcp 的队头阻塞与挂死：
 *
 *  1. **请求 id 多路复用 / 无队头阻塞**：所有请求复用同一条连接，每个带唯一 id，
 *     响应按 id 在 `pending` Map 匹配回各自 Promise。任意多请求同时在飞；一个慢的
 *     `lib.search`(slow lane) 不阻塞后面的 `sys.context`(fast lane)——每个 MCP 工具
 *     handler 各自 await 自己的 request()，从不共享串行队列。
 *  2. **每调用硬超时**：按 lane 取 DEFAULT_TIMEOUT_MS（opts 可覆盖）；超时即 reject
 *     并向扩展发 __cancel__。
 *  3. **掉线快速失败 + 自动接纳重连**：扩展断开即 reject 所有在飞请求（不挂死）；
 *     服务端持续监听，扩展重连即恢复。心跳 __ping__/__pong__ 探活。
 *  4. **分道隔离**：online/slow op 用各自更长超时，不拖累 fast op。
 */

import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  CTRL,
  DEFAULT_TIMEOUT_MS,
  GwRequest,
  GwResponse,
  Lane,
  OPS,
} from "./protocol.js";
import { logger, ingestRemote } from "./logger.js";

/** request() 的可选项。 */
export interface RequestOpts {
  timeoutMs?: number;
  lane?: Lane;
}

/** Gateway 对外暴露的状态快照。 */
export interface GatewayStatus {
  connected: boolean;
  url: string;
  listening: boolean;
  pendingCount: number;
  /** 扩展累计连接次数（每次扩展 dial 进来 +1）。 */
  reconnectAttempts: number;
  hello: unknown | null;
}

interface PendingEntry {
  resolve: (resp: GwResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  op: string;
  lane: Lane;
  startedAt: number;
}

const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 20_000; // 容忍 ~2 个 ping 周期，避免瞬时卡顿误杀连接（与扩展侧 25s 判活配套）
const LISTEN_RETRY_MS = 3_000;

/** 监听 8766、接纳扩展连接、多路复用、可中断的网关服务端。 */
export class Gateway {
  private url: string;
  private host: string;
  private port: number;
  private path: string;

  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;   // 当前连入的扩展（单写者，单连接）
  private listening = false;
  private closedByUser = false;

  /** id → 在飞请求。无界并发的关键。 */
  private pending = new Map<string, PendingEntry>();

  private connectCount = 0;
  private listenRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongDeadline: ReturnType<typeof setTimeout> | null = null;

  private hello: unknown | null = null;
  private seq = 0;

  constructor(url?: string) {
    this.url = url || process.env.SHE_GW_URL || "ws://127.0.0.1:8766/she";
    let host = "127.0.0.1";
    let port = 8766;
    let path = "/she";
    try {
      const u = new URL(this.url);
      host = u.hostname || host;
      port = u.port ? parseInt(u.port, 10) : port;
      path = u.pathname || path;
    } catch {
      /* 用默认值 */
    }
    this.host = host;
    this.port = port;
    this.path = path;
  }

  /* --------------------------- 生命周期 --------------------------- */

  /** 开始监听（幂等）。绑定失败（端口占用）会退避重试，不抛。 */
  connect(): void {
    this.closedByUser = false;
    if (this.wss) return;
    this.startServer();
  }

  /** 永久关闭：停监听/心跳，拒绝所有在飞请求。 */
  close(): void {
    this.closedByUser = true;
    if (this.listenRetryTimer) {
      clearTimeout(this.listenRetryTimer);
      this.listenRetryTimer = null;
    }
    this.stopHeartbeat();
    this.rejectAllPending(new Error("gateway closed"));
    try {
      this.client?.removeAllListeners();
      this.client?.close();
    } catch {
      /* ignore */
    }
    this.client = null;
    try {
      this.wss?.close();
    } catch {
      /* ignore */
    }
    this.wss = null;
    this.listening = false;
  }

  private startServer(): void {
    let wss: WebSocketServer;
    try {
      wss = new WebSocketServer({ host: this.host, port: this.port, path: this.path });
    } catch {
      this.scheduleListenRetry();
      return;
    }
    this.wss = wss;

    wss.on("listening", () => {
      this.listening = true;
    });

    wss.on("error", (err: Error) => {
      // 端口占用等：退避后重试 listen。stderr 不污染 stdout(MCP 通道)。
      // eslint-disable-next-line no-console
      console.error("[she-mcp] gateway listen error:", (err as any)?.message ?? err);
      logger.error("mcp", "监听端口失败，退避重试", { url: this.url, error: (err as any)?.message ?? String(err) });
      this.listening = false;
      try {
        wss.close();
      } catch {
        /* ignore */
      }
      if (this.wss === wss) this.wss = null;
      this.scheduleListenRetry();
    });

    wss.on("connection", (ws: WebSocket) => {
      // 单连接模型：新扩展连入时替换旧的（旧的拒绝其在飞请求）。
      if (this.client && this.client !== ws) {
        try {
          this.client.removeAllListeners();
          this.client.close();
        } catch {
          /* ignore */
        }
        logger.warn("mcp", "扩展重复连入，替换旧连接", { pending: this.pending.size });
        this.rejectAllPending(new Error("gateway client replaced by new connection"));
      }
      this.client = ws;
      this.connectCount += 1;
      logger.info("mcp", "扩展网关已连入", { connectCount: this.connectCount });
      this.startHeartbeat();

      ws.on("message", (data: RawData) => this.onMessage(data));
      ws.on("close", () => this.onClientClose(ws));
      ws.on("error", () => {
        /* 'error' 通常紧跟 'close'，统一在 onClientClose 处理 */
      });
    });
  }

  private onClientClose(ws: WebSocket): void {
    if (this.client !== ws) return; // 旧连接的收尾，忽略
    this.client = null;
    this.stopHeartbeat();
    logger.warn("mcp", "扩展网关断开（在飞请求将快速失败，等待重连）", { pending: this.pending.size });
    // 关键：扩展断开即拒绝所有在飞请求，让调用方快速失败（而非挂死）。
    this.rejectAllPending(
      new Error("extension gateway disconnected (in-flight requests aborted; waiting for reconnect)")
    );
    // 服务端继续监听，等扩展重连。
  }

  private scheduleListenRetry(): void {
    if (this.closedByUser || this.listenRetryTimer) return;
    this.listenRetryTimer = setTimeout(() => {
      this.listenRetryTimer = null;
      if (!this.closedByUser && !this.wss) this.startServer();
    }, LISTEN_RETRY_MS);
    if (this.listenRetryTimer && "unref" in this.listenRetryTimer) {
      (this.listenRetryTimer as unknown as { unref: () => void }).unref();
    }
  }

  /* --------------------------- 心跳 --------------------------- */

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.sendPing(), HEARTBEAT_INTERVAL_MS);
    if (this.heartbeatTimer && "unref" in this.heartbeatTimer) {
      (this.heartbeatTimer as unknown as { unref: () => void }).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongDeadline) {
      clearTimeout(this.pongDeadline);
      this.pongDeadline = null;
    }
  }

  private sendPing(): void {
    if (!this.client || this.client.readyState !== WebSocket.OPEN) return;
    this.rawSend({ id: `ping-${++this.seq}`, op: CTRL.PING });
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    this.pongDeadline = setTimeout(() => {
      // 心跳丢失：踢掉该连接，onClientClose 会拒绝在飞请求；等扩展重连。
      logger.warn("mcp", "心跳丢失，断开该连接等待重连", { timeoutMs: HEARTBEAT_TIMEOUT_MS });
      try {
        this.client?.terminate();
      } catch {
        try {
          this.client?.close();
        } catch {
          /* ignore */
        }
      }
    }, HEARTBEAT_TIMEOUT_MS);
    if (this.pongDeadline && "unref" in this.pongDeadline) {
      (this.pongDeadline as unknown as { unref: () => void }).unref();
    }
  }

  private onPong(): void {
    if (this.pongDeadline) {
      clearTimeout(this.pongDeadline);
      this.pongDeadline = null;
    }
  }

  /* --------------------------- 收消息 --------------------------- */

  private onMessage(data: RawData): void {
    let msg: GwResponse & { op?: string };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg && typeof (msg as { op?: string }).op === "string") {
      const op = (msg as { op?: string }).op;
      if (op === CTRL.PONG) {
        this.onPong();
        return;
      }
      if (op === CTRL.PING) {
        // 扩展也可能探活我们：回 pong。
        this.rawSend({ id: (msg as GwResponse).id || "pong", op: CTRL.PONG });
        return;
      }
      if (op === CTRL.HELLO) {
        this.hello = (msg as GwResponse).result ?? msg;
        logger.info("mcp", "收到扩展 HELLO", this.hello);
        return;
      }
      if (op === CTRL.LOG) {
        // 扩展上报的 eda 侧运行情况 → 落入统一日志（source=eda）
        ingestRemote((msg as GwRequest).params ?? msg);
        return;
      }
    }

    if (!msg || typeof msg.id !== "string") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return; // 迟到/重复响应——丢弃
    clearTimeout(entry.timer);
    this.pending.delete(msg.id);
    entry.resolve(msg);
  }

  /* --------------------------- 发请求（核心 API） --------------------------- */

  request(op: string, params?: Record<string, unknown>, opts?: RequestOpts): Promise<GwResponse> {
    const lane: Lane = opts?.lane || OPS[op]?.lane || "fast";
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS[lane];
    const id = this.nextId(op);

    return new Promise<GwResponse>((resolve, reject) => {
      if (!this.client || this.client.readyState !== WebSocket.OPEN) {
        reject(
          new Error(
            `extension gateway not connected (listening on ${this.url}). ` +
              `在 JLCEDA 里点「SHE 网关 → 启动网关」让扩展连入。(op=${op})`
          )
        );
        if (!this.closedByUser) this.connect(); // 确保在监听
        return;
      }

      const timer = setTimeout(() => {
        const e = this.pending.get(id);
        if (!e) return;
        this.pending.delete(id);
        this.sendCancel(id);
        logger.warn("mcp", "请求超时", { op, lane, timeoutMs, id });
        reject(new Error(`gateway request timeout after ${timeoutMs}ms (op=${op}, lane=${lane}, id=${id})`));
      }, timeoutMs);
      if (timer && "unref" in timer) {
        (timer as unknown as { unref: () => void }).unref();
      }

      this.pending.set(id, { resolve, reject, timer, op, lane, startedAt: Date.now() });

      const frame: GwRequest = { id, op, params, lane };
      if (!this.rawSend(frame)) {
        const e = this.pending.get(id);
        if (e) {
          clearTimeout(e.timer);
          this.pending.delete(id);
        }
        reject(new Error(`gateway send failed (op=${op}); socket not ready`));
      }
    });
  }

  cancel(id: string): void {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(`request cancelled (id=${id})`));
    }
    this.sendCancel(id);
  }

  private sendCancel(targetId: string): void {
    this.rawSend({ id: `cancel-${++this.seq}`, op: CTRL.CANCEL, params: { target: targetId } });
  }

  /* --------------------------- 低层 --------------------------- */

  private rawSend(obj: GwRequest | { id: string; op: string; params?: Record<string, unknown> }): boolean {
    if (!this.client || this.client.readyState !== WebSocket.OPEN) return false;
    try {
      this.client.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  private rejectAllPending(err: Error): void {
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.entries());
    this.pending.clear();
    for (const [, entry] of entries) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private nextId(op: string): string {
    this.seq += 1;
    return `${op.replace(/\./g, "_")}-${Date.now().toString(36)}-${this.seq.toString(36)}`;
  }

  /* --------------------------- 状态 --------------------------- */

  status(): GatewayStatus {
    return {
      connected: this.isConnected(),
      url: this.url,
      listening: this.listening,
      pendingCount: this.pending.size,
      reconnectAttempts: this.connectCount,
      hello: this.hello,
    };
  }

  isConnected(): boolean {
    return !!this.client && this.client.readyState === WebSocket.OPEN;
  }
}
