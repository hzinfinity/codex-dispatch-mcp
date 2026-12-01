import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killProcessTree, resolveCodexCommand } from './codex-binary.js';
import {
  buildDesktopVisibilityHint,
  detectDesktopProjectRoot,
  locateRolloutFile,
  type DesktopLocalProject,
} from './session-locator.js';
import type { ArchiveSessionOptions, CreateSessionOptions, CreateSessionResult } from './types.js';

const DEFAULT_INIT_PROMPT = 'Session initialized. Reply with READY only.';
const DEFAULT_CREATE_TIMEOUT_SEC = 90;
const DEFAULT_RENAME_TIMEOUT_SEC = 15;
const DEFAULT_ARCHIVE_TIMEOUT_SEC = 30;
const MAX_ARCHIVE_ATTEMPTS = 3;
const PROJECT_LIST_SOFT_TIMEOUT_MS = 1000;
const MAX_PROJECT_LIST_PAGES = 5;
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
 * 解析官方 `codex app-server` 的 `project/list` JSON-RPC 响应为统一项目列表
 */
export function parseRpcProjectList(result: unknown): { projects: DesktopLocalProject[]; nextCursor?: string } {
  if (!result || typeof result !== 'object') {
    return { projects: [] };
  }
  const obj = result as Record<string, unknown>;
  const data = Array.isArray(obj.data) ? obj.data : [];
  const projects: DesktopLocalProject[] = [];

  for (const item of data) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const proj = item as Record<string, unknown>;
    const id = typeof proj.id === 'string' && proj.id.trim() ? proj.id.trim() : '';
    const name = typeof proj.name === 'string' && proj.name.trim() ? proj.name.trim() : '已配置项目';
    const rootPaths: string[] = [];

    if (Array.isArray(proj.roots)) {
      for (const root of proj.roots) {
        if (typeof root === 'string' && root.trim()) {
          rootPaths.push(root.trim());
        } else if (root && typeof root === 'object' && typeof (root as Record<string, unknown>).path === 'string') {
          const p = ((root as Record<string, unknown>).path as string).trim();
          if (p) {
            rootPaths.push(p);
          }
        }
      }
    } else if (Array.isArray(proj.rootPaths)) {
      for (const root of proj.rootPaths) {
        if (typeof root === 'string' && root.trim()) {
          rootPaths.push(root.trim());
        }
      }
    }

    if (id && rootPaths.length > 0) {
      projects.push({ id, name, rootPaths });
    }
  }

  const nextCursor = typeof obj.nextCursor === 'string' && obj.nextCursor.trim() ? obj.nextCursor.trim() : undefined;
  return { projects, nextCursor };
}

/**
 * 通过官方 `codex app-server --stdio` 协议创建 `source=vscode`（Codex Desktop 默认列表原生可见）的持久化会话，
 * 优先复用同一 `app-server` 会话调用官方 `project/list` RPC 反查 Desktop 项目分组（零 SQLite 接触），
 * 并在不传 `project_cwd` 时自动归组且为独立 worktree 授权可写。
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
  let explicitProjectCwd: string | undefined;
  if (options.projectCwd?.trim()) {
    const resolvedProjectCwd = path.resolve(options.projectCwd.trim());
    if (!fs.existsSync(resolvedProjectCwd) || !fs.statSync(resolvedProjectCwd).isDirectory()) {
      throw new Error(`project_cwd 不存在或不是有效文件夹：${resolvedProjectCwd}`);
    }
    explicitProjectCwd = resolvedProjectCwd;
  }

  let sessionCwd = explicitProjectCwd ?? worktreeCwd;
  let projectCwdAutoDetected = false;
  let writableRoots: string[] = [];

  // 预先校验显式传入的 writable_roots（若提前有非法路径可立即报错，避免启动无用子进程）
  const sandbox = options.sandbox ?? 'workspace-write';
  writableRoots = resolveWritableRoots(worktreeCwd, sessionCwd, options.writableRoots);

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
      env: { ...process.env, CODEX_HOME: codexHome },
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
    let threadStartSent = false;
    let projectListPageCount = 0;
    let currentProjectListReqId = 10;
    let projectListTimer: NodeJS.Timeout | undefined;
    const rpcProjects: DesktopLocalProject[] = [];

    const clearProjectListTimer = () => {
      if (projectListTimer) {
        clearTimeout(projectListTimer);
        projectListTimer = undefined;
      }
    };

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
      clearProjectListTimer();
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

    const sendThreadStart = () => {
      if (threadStartSent || settled) {
        return;
      }
      threadStartSent = true;
      clearProjectListTimer();

      const projectsForLookup = rpcProjects.length > 0 ? rpcProjects : undefined;
      if (!explicitProjectCwd && options.autoDetectProjectCwd !== false) {
        const detected = detectDesktopProjectRoot(codexHome, worktreeCwd, defaultProjectCwd, projectsForLookup);
        if (detected.projectCwd) {
          sessionCwd = detected.projectCwd;
          projectCwdAutoDetected = true;
        }
      }

      try {
        writableRoots = resolveWritableRoots(worktreeCwd, sessionCwd, options.writableRoots);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return;
      }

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
    };

    const requestProjectListPage = (cursor?: string) => {
      if (threadStartSent || settled) {
        return;
      }
      projectListPageCount += 1;
      currentProjectListReqId = 10 + projectListPageCount - 1;
      clearProjectListTimer();
      projectListTimer = setTimeout(() => {
        // 旧版 CLI 或不响应 project/list 的场景软超时后立即回退 .codex-global-state.json 继续建槽
        sendThreadStart();
      }, PROJECT_LIST_SOFT_TIMEOUT_MS);
      projectListTimer.unref?.();

      sendRpc({
        jsonrpc: '2.0',
        id: currentProjectListReqId,
        method: 'project/list',
        params: cursor ? { cursor } : {},
      });
    };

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
        // 先尝试通过官方 project/list RPC 获取最新桌面项目分组（失败或旧版 CLI 不支持时无缝回退 JSON）
        requestProjectListPage();
        return;
      }

      if (typeof id === 'number' && id === currentProjectListReqId && !threadStartSent) {
        clearProjectListTimer();
        if (!errObj) {
          const parsed = parseRpcProjectList(msg.result);
          if (parsed.projects.length > 0) {
            rpcProjects.push(...parsed.projects);
          }
          if (parsed.nextCursor && projectListPageCount < MAX_PROJECT_LIST_PAGES) {
            requestProjectListPage(parsed.nextCursor);
            return;
          }
        }
        sendThreadStart();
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

          const projectsForHint = rpcProjects.length > 0 ? rpcProjects : undefined;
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
            desktopVisibilityHint: buildDesktopVisibilityHint(codexHome, sessionCwd, projectsForHint),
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
    codexHome?: string;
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
  const resolvedCodexHome = options?.codexHome?.trim() ? path.resolve(options.codexHome.trim()) : undefined;

  return new Promise<void>((resolve, reject) => {
    const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, 'app-server', '--stdio'], {
      cwd: spawnCwd,
      ...(resolvedCodexHome ? { env: { ...process.env, CODEX_HOME: resolvedCodexHome } } : {}),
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

function isTransientFileLockError(message: string): boolean {
  return /(sharing violation|being used by another process|os error 32|os error 5|\bebusy\b|\beperm\b|locked|resource busy)/i.test(
    message,
  );
}

function isActiveOccupationError(message: string): boolean {
  return (
    isTransientFileLockError(message) ||
    /(already active|currently running|in progress|subscribed|loaded|active turn)/i.test(message)
  );
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runSingleArchiveRpc(params: {
  threadId: string;
  method: 'thread/archive' | 'thread/unarchive';
  codexHome: string;
  timeoutSec: number;
  configOverrides?: string[];
  customCodexBin?: string;
}): Promise<{ rolloutFile?: string }> {
  const { threadId, method, codexHome, timeoutSec, configOverrides, customCodexBin } = params;
  const resolvedBin = resolveCodexCommand(customCodexBin);
  const args: string[] = ['app-server', '--stdio'];
  if (configOverrides?.length) {
    for (const item of configOverrides) {
      args.push('-c', item);
    }
  }

  return new Promise<{ rolloutFile?: string }>((resolve, reject) => {
    const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, ...args], {
      cwd: codexHome,
      env: { ...process.env, CODEX_HOME: codexHome },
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
      fail(`调用 ${method} 超时（超过 ${timeoutSec} 秒）。`);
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
          method,
          params: { threadId },
        });
        return;
      }

      if (id === 2) {
        if (errObj) {
          fail(`${method} 失败：${String(errObj.message ?? JSON.stringify(errObj))}`);
          return;
        }
        const result = msg.result && typeof msg.result === 'object' ? (msg.result as Record<string, unknown>) : undefined;
        const thread =
          result?.thread && typeof result.thread === 'object' ? (result.thread as Record<string, unknown>) : undefined;
        const rolloutFile = typeof thread?.path === 'string' && thread.path.trim() ? thread.path.trim() : undefined;
        cleanupAndFinish(() => resolve({ rolloutFile }));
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
        fail(`codex app-server 在 ${method} 完成前意外退出：${detail}`);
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

/**
 * 通过官方 `codex app-server --stdio` 的 `thread/archive` / `thread/unarchive` JSON-RPC 归档或恢复指定 Codex 会话（不直接读写 SQLite）。
 * 若遇到 Windows 文件锁瞬态占用，自动退避重试最多 3 次。
 */
export async function archiveCodexSession(
  options: Required<Pick<ArchiveSessionOptions, 'threadId'>> & Omit<ArchiveSessionOptions, 'threadId'>,
  rawCodexHome: string,
  customCodexBin?: string,
): Promise<{
  threadId: string;
  action: 'archive' | 'unarchive';
  archived: boolean;
  attempts: number;
  rolloutFile?: string;
}> {
  const threadId = options.threadId.trim();
  if (!threadId) {
    throw new Error('thread_id 不能为空。');
  }

  const codexHome = path.resolve(rawCodexHome);
  const unarchive = options.unarchive === true;
  const action: 'archive' | 'unarchive' = unarchive ? 'unarchive' : 'archive';
  const method: 'thread/archive' | 'thread/unarchive' = unarchive ? 'thread/unarchive' : 'thread/archive';
  const timeoutSec =
    options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : DEFAULT_ARCHIVE_TIMEOUT_SEC;

  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= MAX_ARCHIVE_ATTEMPTS; attempt += 1) {
    try {
      const rpcRes = await runSingleArchiveRpc({
        threadId,
        method,
        codexHome,
        timeoutSec,
        configOverrides: options.configOverrides,
        customCodexBin,
      });
      return {
        threadId,
        action,
        archived: !unarchive,
        attempts: attempt,
        ...(rpcRes.rolloutFile ? { rolloutFile: rpcRes.rolloutFile } : {}),
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (isTransientFileLockError(lastError.message) && attempt < MAX_ARCHIVE_ATTEMPTS) {
        await delayMs(400 * attempt);
        continue;
      }

      const actionLabel = unarchive ? '取消归档' : '归档';
      if (isActiveOccupationError(lastError.message)) {
        throw new Error(
          `Codex 会话 ${threadId} ${actionLabel}失败（已尝试 ${attempt} 次）：${lastError.message}。若该会话当前正在 Codex Desktop 窗口打开或仍在运行回合，请先在桌面端切走该会话页签、等待回合结束，或在桌面端手动${actionLabel}。`,
        );
      }
      throw new Error(`Codex 会话 ${threadId} ${actionLabel}失败：${lastError.message}`);
    }
  }

  throw lastError ?? new Error(`Codex 会话 ${threadId} 归档失败。`);
}
