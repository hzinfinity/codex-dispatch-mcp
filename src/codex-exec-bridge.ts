import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildDefaultInitPrompt, deriveSessionTitle } from './codex-app-server.js';
import { killProcessTree, resolveCodexCommand } from './codex-binary.js';
import { locateRolloutFile } from './session-locator.js';
import type {
  CreateSessionOptions,
  CreateSessionResult,
  ExecResumeHandle,
  ExecResumeOptions,
} from './types.js';

const DEFAULT_CREATE_TIMEOUT_SEC = 90;
const MAX_STDERR_TAIL = 4096;

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_STDERR_TAIL ? combined : combined.slice(combined.length - MAX_STDERR_TAIL);
}

/**
 * 增量解析 `codex exec --json` / `codex exec resume --json` 的单行 stdout 事件
 */
function parseExecJsonLine(line: string): { threadId?: string; agentMessage?: string; fatalError?: string } {
  const trimmed = line.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object') {
      return {};
    }
    if (obj.type === 'thread.started' && typeof obj.thread_id === 'string') {
      return { threadId: obj.thread_id };
    }
    if (obj.type === 'turn.failed') {
      const errObj = obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : undefined;
      const msg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof obj.message === 'string' && obj.message) ||
        'Codex 执行失败';
      return { fatalError: msg };
    }
    if (obj.type === 'error' && typeof obj.message === 'string') {
      return { fatalError: obj.message };
    }
    if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        return { agentMessage: item.text };
      }
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * 在指定工作目录冷启动创建一个全新的持久化 Codex 会话并返回其 Thread ID 与 rollout 文件路径
 * 注意：不传入 --ephemeral，确保会话落盘以便后续通过原生 fs.watch + exec_resume 持续驱动
 */
export async function createCodexSession(
  options: CreateSessionOptions,
  sessionsDir: string,
  customCodexBin?: string,
): Promise<CreateSessionResult> {
  const resolvedCwd = path.resolve(options.cwd.trim());
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`工作目录不存在或不是有效文件夹：${resolvedCwd}`);
  }

  const resolvedBin = resolveCodexCommand(customCodexBin);
  const sandbox = options.sandbox ?? 'workspace-write';
  const args: string[] = ['exec', '--json', '--color', 'never', '-C', resolvedCwd, '-s', sandbox];

  if (options.model?.trim()) {
    args.push('-m', options.model.trim());
  }
  if (options.profile?.trim()) {
    args.push('-p', options.profile.trim());
  }
  if (options.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (options.writableRoots?.length) {
    const resolvedRoots = options.writableRoots
      .map((item) => item?.trim())
      .filter((item): item is string => Boolean(item))
      .map((item) => path.resolve(item));
    if (resolvedRoots.length > 0) {
      const tomlArray = `[${resolvedRoots.map((item) => JSON.stringify(item)).join(',')}]`;
      args.push('-c', `sandbox_workspace_write.writable_roots=${tomlArray}`);
    }
  }
  if (options.configOverrides?.length) {
    for (const item of options.configOverrides) {
      args.push('-c', item);
    }
  }
  args.push('-');

  const explicitName = options.name?.trim() || undefined;
  const customInitPrompt = options.initPrompt?.trim() || undefined;
  const sessionName = explicitName || deriveSessionTitle(customInitPrompt);
  const initPrompt = customInitPrompt || buildDefaultInitPrompt(sessionName);
  const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : DEFAULT_CREATE_TIMEOUT_SEC;

  return new Promise<CreateSessionResult>((resolve, reject) => {
    const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, ...args], {
      cwd: resolvedCwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let lineBuf = '';
    let threadId: string | undefined;
    let initialReply: string | undefined;
    let fatalError: string | undefined;
    let stderrTail = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      if (child.pid) {
        void killProcessTree(child.pid);
      }
      reject(new Error(`创建 Codex 会话超时（超过 ${timeoutSec} 秒）。`));
    }, timeoutSec * 1000);
    timer.unref?.();

    const consumeLine = (line: string) => {
      const parsed = parseExecJsonLine(line);
      if (parsed.threadId) {
        threadId = parsed.threadId;
      }
      if (parsed.agentMessage !== undefined) {
        initialReply = parsed.agentMessage;
      }
      if (parsed.fatalError) {
        fatalError = parsed.fatalError;
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lineBuf += chunk;
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        consumeLine(lineBuf.slice(0, idx));
        lineBuf = lineBuf.slice(idx + 1);
        idx = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = appendTail(stderrTail, chunk);
    });

    child.stdin?.on('error', () => {});
    child.stdin?.end(initPrompt, 'utf8');

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(`启动 codex exec 创建会话失败：${err.message}`));
    });

    child.once('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (lineBuf.trim()) {
        consumeLine(lineBuf);
      }

      if (code !== 0 || fatalError || !threadId) {
        const detail = fatalError || stderrTail.trim() || `退出码 ${code}`;
        reject(new Error(`创建 Codex 会话失败：${detail}`));
        return;
      }

      try {
        const sessionInfo = locateRolloutFile(sessionsDir, threadId);
        resolve({
          threadId: sessionInfo.threadId,
          ...(sessionName ? { name: sessionName } : {}),
          cwd: resolvedCwd,
          ...(options.projectCwd?.trim() ? { projectCwd: path.resolve(options.projectCwd.trim()) } : {}),
          ...(options.writableRoots?.length ? { writableRoots: options.writableRoots.map((r) => path.resolve(r)) } : {}),
          rolloutFile: sessionInfo.rolloutFile,
          initialReply,
          source: 'exec',
          desktopVisible: false,
          preferredTransport: 'exec_resume',
          bound: false,
        });
      } catch (err) {
        reject(
          new Error(
            `Codex 会话 ${threadId} 已启动，但未在 ${sessionsDir} 找到持久化 rollout 文件：${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      }
    });
  });
}

/**
 * 使用 `codex exec resume` 独立进程直接驱动指定 Thread ID 执行任务（保留原会话，不依赖桌面 daemon）
 * 注意：`codex exec resume` 不支持 `-C` 参数，因此必须通过 `spawn(..., { cwd })` 传递工作目录
 */
export function startExecResume(
  options: ExecResumeOptions,
  customCodexBin?: string,
): ExecResumeHandle {
  const resolvedBin = resolveCodexCommand(customCodexBin);
  const args: string[] = ['exec', 'resume', '--json', '--all'];

  if (options.model?.trim()) {
    args.push('-m', options.model.trim());
  }
  if (options.skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (options.remote?.trim()) {
    args.push('--remote', options.remote.trim());
  }
  if (options.remoteAuthTokenEnv?.trim()) {
    args.push('--remote-auth-token-env', options.remoteAuthTokenEnv.trim());
  }
  if (options.writableRoots?.length) {
    const resolvedRoots = options.writableRoots
      .map((item) => item?.trim())
      .filter((item): item is string => Boolean(item))
      .map((item) => path.resolve(item));
    if (resolvedRoots.length > 0) {
      const tomlArray = `[${resolvedRoots.map((item) => JSON.stringify(item)).join(',')}]`;
      args.push('-c', `sandbox_workspace_write.writable_roots=${tomlArray}`);
    }
  }
  if (options.configOverrides?.length) {
    for (const item of options.configOverrides) {
      args.push('-c', item);
    }
  }
  args.push(options.threadId, '-');

  const child = spawn(resolvedBin.command, [...resolvedBin.prefixArgs, ...args], {
    cwd: options.cwd?.trim() || undefined,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  let lineBuf = '';
  let lastMessage: string | undefined;
  let fatalError: string | undefined;
  let stderrTail = '';

  const consumeLine = (line: string) => {
    const parsed = parseExecJsonLine(line);
    if (parsed.agentMessage !== undefined) {
      lastMessage = parsed.agentMessage;
    }
    if (parsed.fatalError) {
      fatalError = parsed.fatalError;
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    lineBuf += chunk;
    let idx = lineBuf.indexOf('\n');
    while (idx !== -1) {
      consumeLine(lineBuf.slice(0, idx));
      lineBuf = lineBuf.slice(idx + 1);
      idx = lineBuf.indexOf('\n');
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrTail = appendTail(stderrTail, chunk);
  });

  child.stdin?.on('error', () => {});
  child.stdin?.end(options.message, 'utf8');

  const completion = new Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    lastMessage?: string;
  }>((resolve) => {
    let settled = false;

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        exitCode: null,
        signal: null,
        stderr: err.message,
        lastMessage,
      });
    });

    child.once('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      if (lineBuf.trim()) {
        consumeLine(lineBuf);
      }
      const errOut = fatalError ? `${fatalError}${stderrTail ? ` | ${stderrTail.trim()}` : ''}` : stderrTail.trim();
      resolve({
        exitCode: code,
        signal,
        stderr: errOut,
        lastMessage,
      });
    });
  });

  return {
    pid: child.pid,
    completion,
    cancel: async () => {
      if (child.pid) {
        await killProcessTree(child.pid);
      }
    },
  };
}
