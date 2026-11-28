#!/usr/bin/env node
import fs from 'node:fs';
import { SessionBridgeManager } from './bridge-manager.js';
import { loadConfig } from './config.js';
import { watchRolloutCompletion } from './rollout-watcher.js';
import { locateRolloutFile } from './session-locator.js';

import type { DispatchTransport } from './types.js';

interface CliArgs {
  threadId?: string;
  message?: string;
  messageStdin: boolean;
  watchOnly: boolean;
  resume?: boolean;
  transport?: DispatchTransport;
  timeoutSec?: number;
  cwd?: string;
  profile?: string;
  remote?: string;
  format: 'json' | 'text';
  help: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = {
    messageStdin: false,
    watchOnly: false,
    format: 'json',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      parsed.help = true;
    } else if (token === '--thread' || token === '-t') {
      parsed.threadId = argv[++i];
    } else if (token === '--message' || token === '-m') {
      parsed.message = argv[++i];
    } else if (token === '--message-stdin') {
      parsed.messageStdin = true;
    } else if (token === '--watch-only') {
      parsed.watchOnly = true;
    } else if (token === '--no-resume') {
      parsed.resume = false;
    } else if (token === '--resume') {
      parsed.resume = true;
    } else if (token === '--transport') {
      const tr = argv[++i];
      if (tr !== 'auto' && tr !== 'queue' && tr !== 'exec_resume') {
        throw new Error(`无效的 --transport 参数：${tr}（仅支持 auto / queue / exec_resume）`);
      }
      parsed.transport = tr;
    } else if (token === '--timeout') {
      const raw = argv[++i];
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error(`无效的 --timeout 参数：${raw}`);
      }
      parsed.timeoutSec = num;
    } else if (token === '--cwd' || token === '-C') {
      parsed.cwd = argv[++i];
    } else if (token === '--profile' || token === '-p') {
      parsed.profile = argv[++i];
    } else if (token === '--remote') {
      parsed.remote = argv[++i];
    } else if (token === '--format') {
      const fmt = argv[++i];
      if (fmt !== 'json' && fmt !== 'text') {
        throw new Error(`无效的 --format 参数：${fmt}（仅支持 json 或 text）`);
      }
      parsed.format = fmt;
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  return parsed;
}

function printUsage(): void {
  console.log(`codex-session-watch - 配合 Antigravity 后台异步任务使用的 Codex 会话双向通信桥接 CLI

用法:
  codex-session-watch --thread <THREAD_ID> --message <TEXT> [选项]
  codex-session-watch --thread <THREAD_ID> --watch-only [选项]

选项:
  -t, --thread <ID>       目标 Codex 会话的 Thread ID（必填）
  -m, --message <TEXT>    通过 codex queue 发送的指令内容
      --message-stdin     从 stdin 读取完整指令内容
      --watch-only        仅使用原生 fs.watch 监听下一条 task_complete（不发送新消息）
      --no-resume         调用 codex queue 时不附带 --resume
      --transport <MODE>  传输策略：auto（默认）/ queue / exec_resume
  -C, --cwd <DIR>         传递给 codex queue 或 exec_resume 的工作目录
  -p, --profile <NAME>    传递给 codex queue 的配置 profile
      --remote <ADDR>     传递给 codex queue 的远端 app-server 地址
      --timeout <SEC>     监听超时秒数（默认读取 CODEX_MCP_DEFAULT_TIMEOUT_SEC 或 900）
      --format <json|text> 输出格式（默认 json）
  -h, --help              显示帮助信息`);
}

/**
 * Antigravity 后台异步唤醒桥接 CLI：
 * 1. 先定位 rollout JSONL 并挂起操作系统原生 fs.watch（Windows IOCP / macOS kqueue / Linux inotify）
 * 2. 调用 codex queue 向指定 Thread ID 投递消息
 * 3. 捕获到 task_complete 后打印结果并退出，由 Antigravity 后台任务机制自动唤醒 Gemini
 */
async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  if (!args.threadId?.trim()) {
    throw new Error('缺少必填参数 --thread <THREAD_ID>。');
  }

  const config = loadConfig();
  const timeoutSec = args.timeoutSec ?? config.defaultTimeoutSec;
  const abortController = new AbortController();

  process.once('SIGINT', () => abortController.abort());
  process.once('SIGTERM', () => abortController.abort());

  let result;
  if (args.watchOnly) {
    const info = locateRolloutFile(config.sessionsDir, args.threadId);
    result = await watchRolloutCompletion({
      sessionsDir: config.sessionsDir,
      threadId: info.threadId,
      filePath: info.rolloutFile,
      startOffset: info.sizeBytes,
      requireNewTurn: false,
      timeoutSec,
      signal: abortController.signal,
    });
  } else {
    const message = args.messageStdin ? fs.readFileSync(0, 'utf8') : args.message;
    if (!message || message.trim() === '') {
      throw new Error('缺少消息内容，请传入 --message <TEXT> 或 --message-stdin（或使用 --watch-only）。');
    }

    const manager = new SessionBridgeManager(config);
    result = await manager.ask({
      threadId: args.threadId,
      message,
      resume: args.resume,
      transport: args.transport,
      cwd: args.cwd,
      profile: args.profile,
      remote: args.remote,
      timeoutSec,
      waitWindowSec: 0,
    });
  }

  if (args.format === 'text') {
    if (result.status === 'completed') {
      console.log(result.lastAgentMessage ?? '');
    } else {
      console.error(result.error ?? result.abortReason ?? `监听结束，状态：${result.status}`);
    }
  } else {
    console.log(JSON.stringify(result, null, 2));
  }

  process.exitCode = result.status === 'completed' ? 0 : 1;
}

main().catch((err) => {
  console.error(`[codex-session-watch] 错误：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
