import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killProcessTree, resolveCodexCommand } from './codex-binary.js';
import { buildDesktopVisibilityHint, detectDesktopProjectRoot, locateRolloutFile } from './session-locator.js';
import type { CreateSessionOptions, CreateSessionResult } from './types.js';

const DEFAULT_INIT_PROMPT = 'Session initialized. Reply with READY only.';
const DEFAULT_CREATE_TIMEOUT_SEC = 90;
const DEFAULT_RENAME_TIMEOUT_SEC = 15;
const MAX_STDERR_TAIL = 4096;
const DEFAULT_TITLE_MAX_LEN = 40;

/**
 * 判断文本是否属于无意义的默认握手句，避免被错误提炼为会话标题
 */
function isGenericHandshakeText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized || normalized === 'ready' || normalized === 'ok' || normalized === 'ping') {
    return true;
  }
  return (
    normalized === DEFAULT_INIT_PROMPT.toLowerCase() ||
    normalized.startsWith('session initialized.') ||
    normalized.startsWith('任务初始化：')
  );
}

/**
 * 从提示词或首条真实任务中提炼简洁的 Codex Desktop 侧边栏标题
 */
export function deriveSessionTitle(rawText?: string, maxLen = DEFAULT_TITLE_MAX_LEN): string | undefined {
  if (!rawText) {
    return undefined;
  }
  const firstMeaningfulLine =
    rawText
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:#+|[>*+-]|\d+[.)、])\s*/u, '').trim())
      .find((line) => line.length > 0) ?? '';
  const collapsed = firstMeaningfulLine.replace(/\s+/g, ' ').trim();
  if (!collapsed || isGenericHandshakeText(collapsed)) {
    return undefined;
  }
  const chars = Array.from(collapsed);
  if (chars.length <= maxLen) {
    return collapsed;
  }
  return `${chars.slice(0, maxLen).join('').trimEnd()}…`;
}

/**
 * 生成会话初始化握手提示词：已有任务标题时将其写入首条消息，避免 Desktop 预览仅显示英文样板句
 */
export function buildDefaultInitPrompt(sessionName?: string): string {
  const trimmed = sessionName?.trim();
  if (trimmed) {
    return `任务初始化：${trimmed}。请仅回复 READY。`;
  }
  return DEFAULT_INIT_PROMPT;
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_STDERR_TAIL ? combined : combined.slice(combined.length - MAX_STDERR_TAIL);
}

/**
 * 归一化并校验可写目录列表（自动包含独立 worktree 目录并去重）
 */
function resolveWritableRoots(
  worktreeCwd: string,
  sessionCwd: string,
  extraRoots?: string[],
): string[] {
  const needExplicitRoots =
    sessionCwd.toLowerCase() !== worktreeCwd.toLowerCase() || Boolean(extraRoots?.length);
  if (!needExplicitRoots) {
    return [];
  }

  const candidates = [worktreeCwd, ...(extraRoots ?? [])];
  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) {
      continue;
    }
    const abs = path.resolve(trimmed);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`可写目录不存在或不是有效文件夹：${abs}`);
    }
    const dedupKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      resolved.push(abs);
    }
  }

  return resolved;
}

/**
 * 从 app-server item/completed 通知提取回复文本
 */
function extractAgentMessageFromItem(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') {
    return undefined;
  }
  const obj = item as Record<string, unknown>;
  const itemType = typeof obj.type === 'string' ? obj.type : '';
  if (itemType !== 'agentMessage' && itemType !== 'AgentMessage' && itemType !== 'agent_message') {
    return undefined;
  }
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (Array.isArray(obj.content)) {
    const parts: string[] = [];
    for (const chunk of obj.content) {
      if (chunk && typeof chunk === 'object' && typeof (chunk as Record<string, unknown>).text === 'string') {
        parts.push((chunk as Record<string, unknown>).text as string);
      }
    }
    if (parts.length > 0) {
      return parts.join('\n').trim();
    }
  }
  return undefined;
}

/**
 * 通过官方 `codex app-server --stdio` 协议创建 `source=vscode`（Codex Desktop 默认列表原生可见）的持久化会话，
 * 支持传入 `projectCwd`（精确匹配 Desktop 左侧项目根）与 `writableRoots`（自动授权独立 worktree 可写）。
 */
export async function createDesktopVisibleSession(
  options: CreateSessionOptions,
  sessionsDir: string,
  customCodexBin?: string,
  defaultProjectCwd?: string,
): Promise<CreateSessionResult> {
  const worktreeCwd = path.resolve(options.cwd.trim());
  if (!fs.existsSync(worktreeCwd) || !fs.statSync(worktreeCwd).isDirectory()) {
    throw new Error(`工作目录不存在或不是有效文件夹：${worktreeCwd}`);
  }

  const codexHome = path.dirname(sessionsDir);
  let sessionCwd = worktreeCwd;
  let projectCwdAutoDetected = false;

  if (options.projectCwd?.trim()) {
    const resolvedProjectCwd = path.resolve(options.projectCwd.trim());
    if (!fs.existsSync(resolvedProjectCwd) || !fs.statSync(resolvedProjectCwd).isDirectory()) {
      throw new Error(`project_cwd 不存在或不是有效文件夹：${resolvedProjectCwd}`);
    }
    sessionCwd = resolvedProjectCwd;
  } else if (options.autoDetectProjectCwd !== false) {
    const detected = detectDesktopProjectRoot(codexHome, worktreeCwd, defaultProjectCwd);
    if (detected.projectCwd) {
      sessionCwd = detected.projectCwd;
      projectCwdAutoDetected = true;
    }
  }

  const sandbox = options.sandbox ?? 'workspace-write';
  const writableRoots = resolveWritableRoots(worktreeCwd, sessionCwd, options.writableRoots);
  const resolvedBin = resolveCodexCommand(customCodexBin);
  const args: string[] = ['app-server', '--stdio'];
  if (options.configOverrides?.length) {
    for (const item of options.configOverrides) {
      args.push('-c', item);
    }
  }

  const explicitName = options.name?.trim() || undefined;
  const customInitPrompt = options.initPrompt?.trim() || undefined;
  const sessionName = explicitName || deriveSessionTitle(customInitPrompt);
  const initPrompt = customInitPrompt || buildDefaultInitPrompt(sessionName);
  const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : DEFAULT_CREATE_TIMEOUT_SEC;

  return new Promise<CreateSessionResult>((resolve, reject) => {
    const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, ...args], {
      cwd: sessionCwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let lineBuf = '';
    let stderrTail = '';
    let threadId: string | undefined;
    let threadPath: string | undefined;
    let initialReply: string | undefined;
    let settled = false;

    const sendRpc = (payload: Record<string, unknown>) => {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return;
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
    };

    const cleanupAndFinish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // 忽略关闭 stdin 异常
      }
      if (child.pid) {
        void killProcessTree(child.pid).finally(fn);
      } else {
        fn();
      }
    };

    const fail = (message: string) => {
      cleanupAndFinish(() => reject(new Error(message)));
    };

    const timer = setTimeout(() => {
      fail(`通过 app-server 创建 Desktop 可见会话超时（超过 ${timeoutSec} 秒）。`);
    }, timeoutSec * 1000);
    timer.unref?.();

    const startInitialTurn = () => {
      if (!threadId) {
        fail('thread/start 响应缺少 thread.id。');
        return;
      }
      const turnParams: Record<string, unknown> = {
        threadId,
        input: [{ type: 'text', text: initPrompt }],
      };
      if (writableRoots.length > 0 && sandbox === 'workspace-write') {
        turnParams.sandboxPolicy = {
          type: 'workspaceWrite',
          writableRoots,
        };
      }
      sendRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'turn/start',
        params: turnParams,
      });
    };

    const handleMessage = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) {
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const id = msg.id;
      const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : undefined;

      if (id === 1) {
        if (errObj) {
          fail(`app-server initialize 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
          return;
        }
        sendRpc({ jsonrpc: '2.0', method: 'initialized' });

        const threadStartParams: Record<string, unknown> = {
          cwd: sessionCwd,
          ephemeral: false,
          sandbox,
          ...(options.model?.trim() ? { model: options.model.trim() } : {}),
        };
        if (writableRoots.length > 0 && sandbox === 'workspace-write') {
          threadStartParams.config = {
            sandbox_workspace_write: {
              writable_roots: writableRoots,
            },
          };
        }

        sendRpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'thread/start',
          params: threadStartParams,
        });
        return;
      }

      if (id === 2) {
        if (errObj) {
          fail(`app-server thread/start 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
          return;
        }
        const result = msg.result && typeof msg.result === 'object' ? (msg.result as Record<string, unknown>) : undefined;
        const thread =
          result?.thread && typeof result.thread === 'object' ? (result.thread as Record<string, unknown>) : undefined;
        threadId = typeof thread?.id === 'string' ? thread.id : undefined;
        threadPath = typeof thread?.path === 'string' ? thread.path : undefined;

        if (!threadId) {
          fail('app-server thread/start 响应未返回 thread.id。');
          return;
        }

        if (sessionName) {
          sendRpc({
            jsonrpc: '2.0',
            id: 3,
            method: 'thread/name/set',
            params: { threadId, name: sessionName },
          });
        } else {
          startInitialTurn();
        }
        return;
      }

      if (id === 3) {
        if (errObj) {
          console.error(`[codex-dispatch-mcp] thread/name/set 告警（忽略并继续）：${String(errObj.message ?? '')}`);
        }
        startInitialTurn();
        return;
      }

      if (id === 4) {
        if (errObj) {
          fail(`app-server turn/start 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
        }
        return;
      }

      const method = typeof msg.method === 'string' ? msg.method : '';
      const params = msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : undefined;

      if (method === 'item/completed' && params) {
        const candidate = extractAgentMessageFromItem(params.item);
        if (candidate !== undefined) {
          initialReply = candidate;
        }
        return;
      }

      if (method === 'turn/completed' && params) {
        const turn = params.turn && typeof params.turn === 'object' ? (params.turn as Record<string, unknown>) : undefined;
        const turnStatus = typeof turn?.status === 'string' ? turn.status : 'completed';
        if (turnStatus === 'failed') {
          const turnErr =
            turn?.error && typeof turn.error === 'object'
              ? String((turn.error as Record<string, unknown>).message ?? 'turn/completed status=failed')
              : 'turn/completed status=failed';
          fail(`首轮握手失败：${turnErr}`);
          return;
        }

        const resolvedThreadId = threadId;
        if (!resolvedThreadId) {
          fail('首轮握手完成但缺失 threadId。');
          return;
        }

        cleanupAndFinish(() => {
          let rolloutFile = threadPath;
          if (!rolloutFile || !fs.existsSync(rolloutFile)) {
            try {
              rolloutFile = locateRolloutFile(sessionsDir, resolvedThreadId).rolloutFile;
            } catch (err) {
              reject(
                new Error(
                  `Desktop 可见会话 ${resolvedThreadId} 创建完成，但未在 ${sessionsDir} 找到 rollout 文件：${
                    err instanceof Error ? err.message : String(err)
                  }`,
                ),
              );
              return;
            }
          }

          resolve({
            threadId: resolvedThreadId,
            ...(sessionName ? { name: sessionName } : {}),
            cwd: worktreeCwd,
            projectCwd: sessionCwd,
            projectCwdAutoDetected,
            ...(writableRoots.length > 0 ? { writableRoots } : {}),
            rolloutFile,
            initialReply,
            source: 'vscode',
            desktopVisible: true,
            desktopVisibilityHint: buildDesktopVisibilityHint(codexHome, sessionCwd),
            preferredTransport: 'exec_resume',
            bound: false,
          });
        });
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lineBuf += chunk;
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        handleMessage(lineBuf.slice(0, idx));
        lineBuf = lineBuf.slice(idx + 1);
        idx = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = appendTail(stderrTail, chunk);
    });

    child.stdin?.on('error', () => {});

    child.once('error', (err) => {
      fail(`启动 codex app-server 失败：${err.message}`);
    });

    child.once('close', (code) => {
      if (settled) {
        return;
      }
      if (lineBuf.trim()) {
        handleMessage(lineBuf);
      }
      if (!settled) {
        const detail = stderrTail.trim() || `退出码 ${code}`;
        fail(`codex app-server 在会话创建完成前意外退出：${detail}`);
      }
    });

    // 发送 initialize 请求，以 codex_vscode 身份创建原生 Desktop 可见会话
    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'codex_vscode',
          title: 'Codex Desktop',
          version: '0.172.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    });
  });
}

/**
 * 通过官方 `codex app-server --stdio` 为已有会话补设标题（`thread/name/set`，不触发模型推理）
 */
export async function setCodexThreadName(
  threadId: string,
  name: string,
  options?: {
    cwd?: string;
    customCodexBin?: string;
    timeoutSec?: number;
  },
): Promise<void> {
  const trimmedThreadId = threadId.trim();
  const trimmedName = name.trim();
  if (!trimmedThreadId || !trimmedName) {
    return;
  }

  const resolvedBin = resolveCodexCommand(options?.customCodexBin);
  const timeoutSec =
    options?.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : DEFAULT_RENAME_TIMEOUT_SEC;
  const spawnCwd =
    options?.cwd?.trim() && fs.existsSync(options.cwd.trim()) ? path.resolve(options.cwd.trim()) : undefined;

  return new Promise<void>((resolve, reject) => {
    const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, 'app-server', '--stdio'], {
      cwd: spawnCwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let lineBuf = '';
    let stderrTail = '';
    let settled = false;

    const sendRpc = (payload: Record<string, unknown>) => {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return;
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
    };

    const cleanupAndFinish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // 忽略关闭 stdin 异常
      }
      if (child.pid) {
        void killProcessTree(child.pid).finally(fn);
      } else {
        fn();
      }
    };

    const fail = (message: string) => {
      cleanupAndFinish(() => reject(new Error(message)));
    };

    const timer = setTimeout(() => {
      fail(`通过 app-server 设置会话标题超时（超过 ${timeoutSec} 秒）。`);
    }, timeoutSec * 1000);
    timer.unref?.();

    const handleMessage = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) {
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const id = msg.id;
      const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : undefined;

      if (id === 1) {
        if (errObj) {
          fail(`app-server initialize 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
          return;
        }
        sendRpc({ jsonrpc: '2.0', method: 'initialized' });
        sendRpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'thread/name/set',
          params: { threadId: trimmedThreadId, name: trimmedName },
        });
        return;
      }

      if (id === 2) {
        if (errObj) {
          fail(`app-server thread/name/set 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
          return;
        }
        cleanupAndFinish(() => resolve());
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lineBuf += chunk;
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        handleMessage(lineBuf.slice(0, idx));
        lineBuf = lineBuf.slice(idx + 1);
        idx = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = appendTail(stderrTail, chunk);
    });

    child.stdin?.on('error', () => {});

    child.once('error', (err) => {
      fail(`启动 codex app-server 设置标题失败：${err.message}`);
    });

    child.once('close', (code) => {
      if (settled) {
        return;
      }
      if (lineBuf.trim()) {
        handleMessage(lineBuf);
      }
      if (!settled) {
        const detail = stderrTail.trim() || `退出码 ${code}`;
        fail(`codex app-server 在设置标题完成前意外退出：${detail}`);
      }
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'codex_vscode',
          title: 'Codex Desktop',
          version: '0.172.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    });
  });
}
