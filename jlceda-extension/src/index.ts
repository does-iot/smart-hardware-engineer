/**
 * SHE 控制网关 · JLCEDA 专业版扩展入口
 * --------------------------------------------------------------------------
 * 这是稳定的、由 JLCEDA 托管的 WebSocket 网关。she-mcp 连接它来选型/放置/连线/
 * 导入/布线/导出/回读，在编辑器上下文里执行白名单操作并**回读**结果。
 *
 * 注册函数（被 extension.json 的 headerMenus.registerFn 引用）：
 *   - startGateway()  启动网关 + toast "网关已启动 ws://127.0.0.1:8766/she"
 *   - stopGateway()   关闭网关
 *
 * 文件分工：
 *   protocol.ts  —— 共享协议类型（GwRequest/GwResponse/CTRL/OPS），自包含。
 *   handlers.ts  —— OPS → eda.* 调用派发表（每个写 op 带独立回读）。
 *   gateway.ts   —— WS 连接 + 并发派发（消除队头阻塞）+ ping/cancel + token。
 *
 * 设计原则（见 ../references 与 memory/L2-principles）：
 *   不靠返回值，靠回读；只暴露白名单；只在回环通信；建议加一次性 token。
 *
 * 文档：
 *   - 扩展开发指南: https://prodocs.lceda.cn/cn/api/guide/
 *   - SYS_WebSocket: https://prodocs.lceda.cn/cn/api/reference/pro-api.sys_websocket.html
 *   - 类型定义: @jlceda/pro-api-types
 */

import { start, stop, isRunning, getEndpoint } from "./gateway";

declare const eda: any;

const DEFAULT_PORT = 8766;
const DEFAULT_PATH = "/she";

/** toast 工具（SYS_Message 在不同版本方法名可能不同，best-effort） */
function toast(text: string): void {
  // TODO(verify-live): 确认 SYS_Message 的 toast 方法名（showToastMessage / toast / submitToast）
  try {
    eda.sys_Message?.showToastMessage?.(text);
  } catch {
    /* ignore */
  }
}

/**
 * 启动网关。被 extension.json 的菜单项 registerFn="startGateway" 触发。
 * 每个 JLCEDA 会话点一次即可，网关随 JLCEDA 常驻。
 */
export function startGateway(): void {
  if (isRunning()) {
    toast(`SHE 网关已在运行 ${getEndpoint()}`);
    return;
  }
  try {
    const uri = start(DEFAULT_PORT, DEFAULT_PATH, {
      // token: "",       // 如需校验，在此设置一次性 token，并同步给 she-mcp
      // allowEval: false // 逃生舱默认关闭
    });
    toast(`网关已启动 ${uri}`);
  } catch (err) {
    // 最常见原因：未启用扩展的"外部交互权限" → SYS_WebSocket 始终 throw
    toast(`网关启动失败：${String((err as any)?.message ?? err)}（检查扩展外部交互权限）`);
    eda.sys_Log?.add?.(`[SHE] startGateway 失败: ${String(err)}`);
  }
}

/**
 * 停止网关。被 extension.json 的菜单项 registerFn="stopGateway" 触发。
 */
export function stopGateway(): void {
  if (!isRunning()) {
    toast("SHE 网关未在运行");
    return;
  }
  try {
    stop();
    toast("SHE 网关已停止");
  } catch (err) {
    eda.sys_Log?.add?.(`[SHE] stopGateway 失败: ${String(err)}`);
  }
}
