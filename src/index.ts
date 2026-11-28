#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SessionBridgeManager } from './bridge-manager.js';
import { loadConfig } from './config.js';
import { createCodexMcpServer } from './server.js';

/**
 * MCP Server 主入口：通过 stdio 提供已有 Codex 会话双向通信能力，诊断日志仅写 stderr
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const manager = new SessionBridgeManager(config);
  const mcpServer = createCodexMcpServer(manager);
  const transport = new StdioServerTransport();

  let closing = false;
  const gracefulShutdown = async (signalName: string) => {
    if (closing) {
      return;
    }
    closing = true;
    console.error(`[codex-dispatch-mcp] 收到 ${signalName}，正在释放原生文件监听句柄...`);
    try {
      await manager.shutdown();
      await mcpServer.close();
    } catch (err) {
      console.error('[codex-dispatch-mcp] 关闭过程中出现异常：', err);
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'));

  await mcpServer.connect(transport);
  console.error(`[codex-dispatch-mcp] 已就绪 (sessionsDir=${config.sessionsDir})`);
}

main().catch((err) => {
  console.error('[codex-dispatch-mcp] 启动失败：', err);
  process.exit(1);
});
