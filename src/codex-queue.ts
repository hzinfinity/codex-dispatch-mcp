import { spawn } from 'node:child_process';
import { killProcessTree, resolveCodexCommand } from './codex-binary.js';
import type { QueueSendOptions, QueueSendResult } from './types.js';

const QUEUE_COMMAND_TIMEOUT_MS = 30_000;

/**
 * 识别 `codex queue --resume` 虽然退出码为 0 但实际唤醒失败的告警文本
 */
export function detectResumeWarning(stdout: string, stderr: string): string | undefined {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const matched: string[] = [];
  for (const line of lines) {
    const isResumeWarn =
      (/(warning|warn)/i.test(line) && /resume/i.test(line)) ||
      /(failed to resume|resume failed|could not resume|unable to resume)/i.test(line) ||
      /(daemon.*not running|no.*daemon|app-server.*not running)/i.test(line);

    if (isResumeWarn && !matched.includes(line)) {
      matched.push(line);
    }
  }

  return matched.length > 0 ? matched.join(' | ') : undefined;
}

/**
 * 调用 `codex queue` 向指定的已有 Codex 会话投递指令
 * 默认附带 `--resume`，以唤醒处于空闲或后台的本地/远端会话消费消息
 */
export async function enqueueCodexMessage(
  options: QueueSendOptions,
  customCodexBin?: string,
): Promise<QueueSendResult> {
  const threadId = options.threadId.trim();
  const message = options.message;
  if (!threadId) {
    throw new Error('thread_id 不能为空。');
  }
  if (!message || message.trim() === '') {
    throw new Error('message 不能为空。');
  }

  const resolved = resolveCodexCommand(customCodexBin);
  const args: string[] = ['queue', '--thread', threadId, '--message', message];

  if (options.resume !== false) {
    args.push('--resume');
  }
  if (options.cwd?.trim()) {
    args.push('-C', options.cwd.trim());
  }
  if (options.profile?.trim()) {
    args.push('-p', options.profile.trim());
  }
  if (options.remote?.trim()) {
    args.push('--remote', options.remote.trim());
  }
  if (options.remoteAuthTokenEnv?.trim()) {
    args.push('--remote-auth-token-env', options.remoteAuthTokenEnv.trim());
  }
  if (options.configOverrides?.length) {
    for (const item of options.configOverrides) {
      args.push('-c', item);
    }
  }

  const commandSummary = `codex queue --thread ${threadId}${options.resume !== false ? ' --resume' : ''}`;

  return new Promise<QueueSendResult>((resolve) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd: options.cwd?.trim() || undefined,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      if (child.pid) {
        void killProcessTree(child.pid);
      }
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      resolve({
        ok: false,
        exitCode: null,
        stdout: trimmedOut,
        stderr: trimmedErr || `codex queue 执行超时（超过 ${QUEUE_COMMAND_TIMEOUT_MS / 1000} 秒）`,
        commandSummary,
        resumeWarning: detectResumeWarning(trimmedOut, trimmedErr),
      });
    }, QUEUE_COMMAND_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const trimmedOut = stdout.trim();
      resolve({
        ok: false,
        exitCode: null,
        stdout: trimmedOut,
        stderr: err.message,
        commandSummary,
        resumeWarning: detectResumeWarning(trimmedOut, err.message),
      });
    });

    child.once('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      resolve({
        ok: code === 0,
        exitCode: code,
        stdout: trimmedOut,
        stderr: trimmedErr,
        commandSummary,
        resumeWarning: detectResumeWarning(trimmedOut, trimmedErr),
      });
    });
  });
}
