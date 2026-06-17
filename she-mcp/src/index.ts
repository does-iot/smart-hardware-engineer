#!/usr/bin/env node
/**
 * she-jlceda-mcp —— 可靠的自建 MCP stdio 服务器。
 *
 * 由 Codex 以 stdio MCP 启动。它通过单条 WebSocket 连到自建的 JLCEDA 扩展网关
 * （ws://127.0.0.1:8766/she，可用 env SHE_GW_URL 覆盖），把 MCP 工具调用映射成
 * 网关 op，由网关在 eda.* 上下文里执行并回读。
 *
 * 可靠性要点（详见 README.md 与 gateway.ts）：
 *  - 每个 tools/call 各自独立 await gateway.request → 真并发、无队头阻塞。
 *  - 每调用按 lane 硬超时；超时 reject 并向网关发 __cancel__。
 *  - 网关掉线时所有在飞请求快速失败（不挂死）；客户端自动重连 + 心跳。
 *
 * 注意：MCP 走 stdout 传输，因此所有日志必须打到 stderr，绝不能污染 stdout。
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { Gateway } from "./gateway.js";
import { buildTools, buildToolIndex, ToolCtx, ToolDef, ToolResult } from "./tools.js";

/** 日志只许进 stderr（stdout 是 MCP 通道）。 */
function logErr(...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.error("[she-mcp]", ...args);
}

/* ===================== 进程级加固（stdio MCP 绝不被并发/重连掀翻） ===================== *
 * 故障复盘：she-mcp 进程仍活、仍监听 8766，但 Codex↔she-mcp 的 stdio 传输死了（Transport closed）。
 * 根因有三类，这里逐一根治：
 *  (1) 杂散异步异常（定时器/ws/并发回调）→ 默认会让进程退出/不可控；用全局兜底**记录但不退出**。
 *  (2) 任何写到 **stdout** 的非 JSON-RPC 文本都会破坏帧 → Codex 解析失败而关闭传输；
 *      把 console.log 改道 stderr，杜绝污染源。
 *  (3) 传输一旦关闭（Codex 断开/stdin EOF），进程必须**干净退出释放 8766**，否则变僵尸占端口。
 */
// (2) 任何 console.log 改走 stderr，永不污染 stdout 的 MCP 帧。
// eslint-disable-next-line no-console
console.log = (...a: unknown[]): void => { console.error("[she-mcp:stdout-guard]", ...a); };
// (1) 全局兜底：并发工具调用 / 网关重连期间的杂散异步异常，记录但**不退出**，保持 stdio 服务存活。
process.on("uncaughtException", (err) => logErr("uncaughtException(已兜底,不退出):", (err as any)?.stack ?? err));
process.on("unhandledRejection", (reason) => logErr("unhandledRejection(已兜底,不退出):", (reason as any)?.stack ?? reason));

async function main(): Promise<void> {
  const gwUrl = process.env.SHE_GW_URL || "ws://127.0.0.1:8766/she";

  // 急切连接：进程一起就开始连网关并保持自动重连。
  // 连不上不致命——工具调用时会返回清晰的"网关未连接"错误。
  const gateway = new Gateway(gwUrl);
  gateway.connect();

  const ctx: ToolCtx = { gateway };
  const tools: ToolDef[] = buildTools();
  const index = buildToolIndex();

  const server = new Server(
    { name: "she-jlceda-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  // tools/list：导出 tools.ts 里的全部工具。
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  // tools/call：派发到对应工具的 handler。
  // 每个调用相互独立 await（SDK 本身并发处理请求）→ 无队头阻塞。
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const def = index.get(name);

    if (!def) {
      return toMcpResult({ result: null, isError: true, error: `unknown tool: ${name}` });
    }

    let out: ToolResult;
    try {
      const handler = def.handler!;
      out = await handler(args, ctx, def);
    } catch (err: any) {
      out = { result: null, isError: true, error: String(err?.message ?? err), rootcause: "bridge" };
    }
    return toMcpResult(out);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logErr(`started; gateway=${gwUrl}; tools=${tools.length}; eval=${process.env.SHE_ALLOW_EVAL === "1" ? "on" : "off"}`);

  // 优雅退出：关掉网关（拒绝在飞请求、停心跳/重连）并释放 8766。
  let exiting = false;
  const shutdown = (code: number, why: string) => {
    if (exiting) return;
    exiting = true;
    logErr(`shutdown(${why}) → 关闭网关、释放 8766`);
    try { gateway.close(); } catch { /* ignore */ }
    process.exit(code);
  };
  // (3) stdio 传输关闭（Codex 断开 / stdin EOF）→ 进程必须退出，绝不变僵尸占 8766。
  transport.onclose = () => shutdown(0, "stdio transport closed");
  server.onclose = () => shutdown(0, "server closed");
  process.stdin.on("end", () => shutdown(0, "stdin end"));
  process.stdin.on("close", () => shutdown(0, "stdin close"));
  process.on("SIGINT", () => shutdown(0, "SIGINT"));
  process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
}

/** 把 ToolResult 转成 MCP tool result（JSON 文本内容 + isError）。 */
function toMcpResult(out: ToolResult): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  // 统一把 result + readback + meta 打成一段 JSON 文本，方便 Codex 解析。
  const payload: Record<string, unknown> = {};
  if (out.isError) {
    payload.ok = false;
    if (out.error) payload.error = out.error;
    if (out.rootcause) payload.rootcause = out.rootcause;
  } else {
    payload.ok = true;
  }
  if (out.result !== undefined) payload.result = out.result;
  if (out.readback !== undefined) payload.readback = out.readback;
  if (out.meta !== undefined) payload.meta = out.meta;

  return {
    // 安全序列化：eda 返回值可能含循环引用/BigInt，原始 JSON.stringify 会抛 →
    // 抛在响应阶段会让该请求失败甚至连累传输。这里兜底成可读错误，绝不抛。
    content: [{ type: "text", text: safeJson(payload) }],
    isError: out.isError === true,
  };
}

/** 永不抛的 JSON 序列化：处理循环引用与 BigInt；失败则降级为错误说明。 */
function safeJson(v: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      v,
      (_k, val) => {
        if (typeof val === "bigint") return val.toString();
        if (typeof val === "object" && val !== null) {
          if (seen.has(val as object)) return "[Circular]";
          seen.add(val as object);
        }
        return val;
      },
      2
    );
  } catch (e: any) {
    return JSON.stringify({ ok: false, error: "结果无法序列化（已兜底）", detail: String(e?.message ?? e) });
  }
}

main().catch((err) => {
  logErr("fatal:", err?.stack ?? err);
  process.exit(1);
});
