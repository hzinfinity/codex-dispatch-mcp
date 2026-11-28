import os from 'node:os';
import path from 'node:path';
import type { BridgeConfig, DispatchTransport } from './types.js';

const VALID_TRANSPORTS: ReadonlySet<DispatchTransport> = new Set(['auto', 'queue', 'exec_resume']);

/**
 * 解析正整数环境变量，非法值时回退默认值
 */
function parsePositiveInt(raw: string | undefined, fallback: number, envName: string): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(`[codex-dispatch-mcp] 环境变量 ${envName}="${raw}" 不是有效的正整数，已回退默认值 ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * 解析布尔环境变量
 */
function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  return fallback;
}

/**
 * 解析默认传输策略环境变量
 */
function parseTransport(raw: string | undefined, fallback: DispatchTransport): DispatchTransport {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase() as DispatchTransport;
  if (!VALID_TRANSPORTS.has(normalized)) {
    console.error(
      `[codex-dispatch-mcp] 环境变量 CODEX_MCP_DEFAULT_TRANSPORT="${raw}" 无效，已回退默认值 ${fallback}`,
    );
    return fallback;
  }
  return normalized;
}

/**
 * 从环境变量加载会话桥接配置
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const codexHome = path.resolve(env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'));
  const sessionsDir = path.join(codexHome, 'sessions');
  const codexBin = env.CODEX_BIN?.trim() || undefined;
  const defaultTimeoutSec = parsePositiveInt(
    env.CODEX_MCP_DEFAULT_TIMEOUT_SEC,
    900,
    'CODEX_MCP_DEFAULT_TIMEOUT_SEC',
  );
  const defaultWaitWindowSec = parsePositiveInt(
    env.CODEX_MCP_WAIT_WINDOW_SEC,
    45,
    'CODEX_MCP_WAIT_WINDOW_SEC',
  );
  const defaultResume = parseBoolean(env.CODEX_MCP_DEFAULT_RESUME, true);
  const defaultTransport = parseTransport(env.CODEX_MCP_DEFAULT_TRANSPORT, 'auto');
  const rawDefaultProjectCwd = env.CODEX_MCP_DEFAULT_PROJECT_CWD?.trim();
  const defaultProjectCwd = rawDefaultProjectCwd ? path.resolve(rawDefaultProjectCwd) : undefined;

  return {
    codexHome,
    sessionsDir,
    codexBin,
    defaultTimeoutSec,
    defaultWaitWindowSec,
    defaultResume,
    defaultTransport,
    ...(defaultProjectCwd ? { defaultProjectCwd } : {}),
  };
}
