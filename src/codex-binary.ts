import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 解析后的 Codex 启动命令描述
 */
export interface ResolvedCodexCommand {
  command: string;
  prefixArgs: string[];
  resolvedFrom: string;
}

const JS_SCRIPT_EXTS = new Set(['.js', '.mjs', '.cjs']);

/**
 * 根据路径特征决定如何直接拉起目标可执行文件或包装脚本
 */
function resolveFromCandidatePath(candidatePath: string): ResolvedCodexCommand {
  const ext = path.extname(candidatePath).toLowerCase();

  // 若传入或查找到的是 Node 脚本，直接用当前 Node 进程执行，绕开 shell 包装层
  if (JS_SCRIPT_EXTS.has(ext)) {
    return {
      command: process.execPath,
      prefixArgs: [candidatePath],
      resolvedFrom: candidatePath,
    };
  }

  // Windows 下 npm/pnpm 全局安装会产生 codex.cmd / codex.ps1，优先定位底层 codex.js
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '')) {
    const dir = path.dirname(candidatePath);
    const underlyingCodexJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(underlyingCodexJs)) {
      return {
        command: process.execPath,
        prefixArgs: [underlyingCodexJs],
        resolvedFrom: `${candidatePath} -> ${underlyingCodexJs}`,
      };
    }

    if (ext === '.cmd' || ext === '.bat') {
      return {
        command: process.env.ComSpec || 'cmd.exe',
        prefixArgs: ['/d', '/s', '/c', candidatePath],
        resolvedFrom: candidatePath,
      };
    }
  }

  return {
    command: candidatePath,
    prefixArgs: [],
    resolvedFrom: candidatePath,
  };
}

/**
 * 在 Windows 环境中通过 where.exe 查找可用的 codex 路径
 */
function findCodexViaWhereWindows(): string | undefined {
  try {
    const output = execFileSync('where.exe', ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const candidates = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && fs.existsSync(line));

    // 优先顺序：.exe -> .cmd/.bat -> 无扩展名 -> 其他
    const exe = candidates.find((item) => item.toLowerCase().endsWith('.exe'));
    if (exe) return exe;
    const cmd = candidates.find((item) => /\.(cmd|bat)$/i.test(item));
    if (cmd) return cmd;
    return candidates[0];
  } catch {
    return undefined;
  }
}

/**
 * 解析当前环境用于启动 Codex CLI 的命令和前置参数
 */
export function resolveCodexCommand(customBin?: string): ResolvedCodexCommand {
  if (customBin && customBin.trim() !== '') {
    const trimmed = customBin.trim();
    const looksLikePath = trimmed.includes('/') || trimmed.includes('\\') || /\.[a-z0-9]+$/i.test(trimmed);
    if (looksLikePath && fs.existsSync(trimmed)) {
      return resolveFromCandidatePath(path.resolve(trimmed));
    }
    if (process.platform === 'win32' && !looksLikePath) {
      return {
        command: trimmed,
        prefixArgs: [],
        resolvedFrom: trimmed,
      };
    }
    return resolveFromCandidatePath(trimmed);
  }

  if (process.platform === 'win32') {
    const located = findCodexViaWhereWindows();
    if (located) {
      return resolveFromCandidatePath(located);
    }
    throw new Error('未在 PATH 中找到 codex 可执行文件，请安装 @openai/codex 或通过 CODEX_BIN 显式指定路径。');
  }

  return {
    command: 'codex',
    prefixArgs: [],
    resolvedFrom: 'PATH:codex',
  };
}

/**
 * 检查进程是否仍然存活
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 跨平台终止指定 PID 及其整棵子进程树，防止留下孤儿进程
 */
export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', () => resolve());
      killer.once('close', () => resolve());
    });
    return;
  }

  // 非 Windows 环境优先向进程组发送 SIGTERM，再降级到单进程
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }

  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程已退出，忽略错误
    }
  }
}
