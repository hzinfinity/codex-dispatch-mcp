import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * 创建测试用临时 CODEX_HOME 及模拟 codex CLI（同时支持 queue / exec / exec resume）
 */
function setupMockCodexEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-bridge-e2e-'));
  tempDirs.push(rootDir);

  const codexHome = path.join(rootDir, 'codex-home');
  const dayDir = path.join(codexHome, 'sessions', '2026', '11', '28');
  fs.mkdirSync(dayDir, { recursive: true });

  const worktreeDir = path.join(rootDir, 'wt-feature');
  const projectRoot = path.join(rootDir, 'desktop-project');
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  const threadId = '01a1e52f-c896-7183-9d56-a275d04237c2';
  const rolloutFile = path.join(dayDir, `rollout-2026-11-28T00-00-00-${threadId}.jsonl`);
  fs.writeFileSync(
    rolloutFile,
    JSON.stringify({
      timestamp: '2026-11-27T16:00:00.000Z',
      type: 'session_meta',
      payload: { id: threadId, cwd: rootDir },
    }) + '\n',
    'utf8',
  );

  const createdThreadId = '01a21b94-fec4-7ed2-abbf-7161b9a07777';
  const createdRolloutFile = path.join(dayDir, `rollout-2026-11-28T00-00-05-${createdThreadId}.jsonl`);

  const fakeCodexPath = path.join(rootDir, 'fake-codex.mjs');
  fs.writeFileSync(
    fakeCodexPath,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const sub = args[0];

if (sub === 'app-server' && args[1] === '--stdio') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    } else if (msg.method === 'thread/start') {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { thread: { id: ${JSON.stringify(createdThreadId)}, source: 'vscode', path: ${JSON.stringify(createdRolloutFile)} } }
      }));
    } else if (msg.method === 'thread/name/set') {
      fs.appendFileSync(
        path.join(${JSON.stringify(codexHome)}, 'session_index.jsonl'),
        JSON.stringify({ id: msg.params.threadId, thread_name: msg.params.name }) + '\\n',
        'utf8'
      );
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    } else if (msg.method === 'thread/archive') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } }));
    } else if (msg.method === 'thread/unarchive') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } }));
    } else if (msg.method === 'turn/start') {
      fs.writeFileSync(
        ${JSON.stringify(createdRolloutFile)},
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'session_meta',
          payload: { id: ${JSON.stringify(createdThreadId)}, source: 'vscode', cwd: process.cwd() },
        }) + '\\n',
        'utf8',
      );
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't0' } } }));
      setTimeout(() => {
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'agentMessage', text: 'READY' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't0', status: 'completed' } } }));
      }, 20);
    }
  });
} else if (sub === 'exec' && args[1] === 'resume') {
  const targetThread = args[args.length - 2];
  const prompt = fs.readFileSync(0, 'utf8');
  const targetFile = targetThread === ${JSON.stringify(createdThreadId)}
    ? ${JSON.stringify(createdRolloutFile)}
    : ${JSON.stringify(rolloutFile)};

  if (prompt.includes('HOLD_NO_COMPLETE')) {
    setTimeout(() => process.exit(0), 15000);
  } else {
    const turnId = 'turn-exec-' + Date.now();
    const hasWritableConfig = args.some((a) => a.startsWith('sandbox_workspace_write.writable_roots='));
    const reply = 'exec_resume已执行(' + process.cwd() + ',writable=' + hasWritableConfig + '): ' + prompt.trim();
    console.log(JSON.stringify({ type: 'thread.started', thread_id: targetThread }));
    setTimeout(() => {
      fs.appendFileSync(
        targetFile,
        [
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: turnId, root_turn_id: turnId },
          }),
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: turnId,
              root_turn_id: turnId,
              last_agent_message: reply,
            },
          }),
        ].join('\\n') + '\\n',
        'utf8',
      );
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: reply } }));
      process.exit(0);
    }, 45);
  }
} else if (sub === 'exec') {
  const prompt = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(
    ${JSON.stringify(createdRolloutFile)},
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'session_meta',
      payload: { id: ${JSON.stringify(createdThreadId)}, cwd: process.cwd() },
    }) + '\\n',
    'utf8',
  );
  console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(createdThreadId)} }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm0', type: 'agent_message', text: 'READY:' + prompt.trim() } }));
  process.exit(0);
} else if (sub === 'queue') {
  const threadIdx = args.indexOf('--thread');
  const msgIdx = args.indexOf('--message');
  const targetThread = threadIdx !== -1 ? args[threadIdx + 1] : '';
  const msg = msgIdx !== -1 ? args[msgIdx + 1] : '';

  if (targetThread !== ${JSON.stringify(threadId)}) {
    console.error('Unknown thread:', targetThread);
    process.exit(1);
  }

  console.log('Queued message for thread ' + targetThread);
  if (!msg.includes('HOLD_NO_COMPLETE')) {
    setTimeout(() => {
      const turnId = 'turn-queue-' + Date.now();
      fs.appendFileSync(
        ${JSON.stringify(rolloutFile)},
        [
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: turnId, root_turn_id: turnId },
          }),
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: turnId,
              root_turn_id: turnId,
              last_agent_message: 'Codex已保留原会话并回复: ' + msg,
            },
          }),
        ].join('\\n') + '\\n',
        'utf8',
      );
    }, 40);
  }
} else {
  console.error('Unsupported subcommand:', sub);
  process.exit(2);
}
`,
    'utf8',
  );

  return { rootDir, codexHome, worktreeDir, projectRoot, threadId, createdThreadId, fakeCodexPath };
}

describe('codex-dispatch-mcp (单会话与多并发自动建槽 E2E)', () => {
  it('通过 MCP Stdio 客户端跑通全部 10 个工具（含 codex_create_session、codex_watch_list 与 codex_archive_session）', async () => {
    const { codexHome, worktreeDir, projectRoot, threadId, createdThreadId, fakeCodexPath } = setupMockCodexEnv();
    const serverEntry = path.resolve(process.cwd(), 'dist', 'index.js');
    expect(fs.existsSync(serverEntry)).toBe(true);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        CODEX_BIN: fakeCodexPath,
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'bridge-e2e-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const toolsResp = await client.listTools();
      const toolNames = toolsResp.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'codex_archive_session',
        'codex_ask',
        'codex_bind',
        'codex_create_session',
        'codex_queue_send',
        'codex_sessions',
        'codex_wait_reply',
        'codex_watch_cancel',
        'codex_watch_list',
        'codex_watch_status',
      ]);
      const askTool = toolsResp.tools.find((t) => t.name === 'codex_ask');
      const queueSendTool = toolsResp.tools.find((t) => t.name === 'codex_queue_send');
      expect(askTool?.inputSchema?.properties).toHaveProperty('exclusive_desktop');
      expect(queueSendTool?.inputSchema?.properties).toHaveProperty('exclusive_desktop');

      // 1. 绑定默认会话 UUID
      const bindResp = await client.callTool({
        name: 'codex_bind',
        arguments: { thread_id: threadId },
      });
      const bindData = JSON.parse((bindResp.content[0] as { text: string }).text);
      expect(bindData.bound).toBe(true);
      expect(bindData.defaultThreadId).toBe(threadId);

      // 2. 自动为独立 worktree 创建 Desktop 可见会话（传 project_cwd 归入桌面项目分组，cwd 锁定在 worktree）
      const createResp = await client.callTool({
        name: 'codex_create_session',
        arguments: {
          cwd: worktreeDir,
          project_cwd: projectRoot,
          name: 'DEV: opt-feature',
          skip_git_repo_check: true,
        },
      });
      expect(createResp.isError).not.toBe(true);
      const createData = JSON.parse((createResp.content[0] as { text: string }).text);
      expect(createData.threadId).toBe(createdThreadId);
      expect(createData.name).toBe('DEV: opt-feature');
      expect(createData.cwd).toBe(worktreeDir);
      expect(createData.projectCwd).toBe(projectRoot);
      expect(createData.writableRoots).toEqual([worktreeDir]);
      expect(createData.source).toBe('vscode');
      expect(createData.desktopVisible).toBe(true);
      expect(createData.preferredTransport).toBe('exec_resume');
      expect(createData.bound).toBe(false);

      // 验证 codex_sessions 能同时返回 session_index.jsonl 中的标题
      const sessionsResp = await client.callTool({ name: 'codex_sessions', arguments: { limit: 10 } });
      const sessionsData = JSON.parse((sessionsResp.content[0] as { text: string }).text);
      const createdRow = sessionsData.sessions.find((s: { threadId: string }) => s.threadId === createdThreadId);
      expect(createdRow?.name).toBe('DEV: opt-feature');

      // 验证原绑定会话未受影响
      const checkBind = await client.callTool({ name: 'codex_bind', arguments: {} });
      expect(JSON.parse((checkBind.content[0] as { text: string }).text).defaultThreadId).toBe(threadId);

      // 3. 向新建会话并发扇出（自动走 exec_resume + worktreeDir，免去手动降级）
      const sendNewResp = await client.callTool({
        name: 'codex_queue_send',
        arguments: {
          thread_id: createdThreadId,
          message: '在独立worktree执行开发',
          skip_git_repo_check: true,
        },
      });
      const sendNewData = JSON.parse((sendNewResp.content[0] as { text: string }).text);
      expect(sendNewData.transportUsed).toBe('exec_resume');

      const waitNewResp = await client.callTool({
        name: 'codex_wait_reply',
        arguments: { watch_id: sendNewData.watchId, wait_window_sec: 10 },
      });
      const waitNewData = JSON.parse((waitNewResp.content[0] as { text: string }).text);
      expect(waitNewData.status).toBe('completed');
      expect(waitNewData.lastAgentMessage).toContain('exec_resume已执行');
      expect(waitNewData.lastAgentMessage).toContain('writable=true');
      expect(waitNewData.lastAgentMessage).toContain('wt-feature');

      // 4. 向原默认会话使用 codex_ask（免传 thread_id，走 queue 通道）
      const askResp = await client.callTool({
        name: 'codex_ask',
        arguments: {
          message: '默认会话验收',
          wait_window_sec: 10,
        },
      });
      const askData = JSON.parse((askResp.content[0] as { text: string }).text);
      expect(askData.status).toBe('completed');
      expect(askData.transportUsed).toBe('queue');
      expect(askData.lastAgentMessage).toBe('Codex已保留原会话并回复: 默认会话验收');

      // 5. 长任务超时窗口返回 watching (isError=false) + codex_watch_list 盘点 + 取消
      const slowResp = await client.callTool({
        name: 'codex_ask',
        arguments: {
          message: 'HOLD_NO_COMPLETE',
          wait_window_sec: 1,
        },
      });
      expect(slowResp.isError).not.toBe(true);
      const slowData = JSON.parse((slowResp.content[0] as { text: string }).text);
      expect(slowData.status).toBe('watching');
      expect(slowData.timedOutWaitWindow).toBe(true);

      const listResp = await client.callTool({
        name: 'codex_watch_list',
        arguments: {},
      });
      const listData = JSON.parse((listResp.content[0] as { text: string }).text);
      expect(listData.total).toBe(3);
      expect(listData.watchingCount).toBe(1);

      const cancelResp = await client.callTool({
        name: 'codex_watch_cancel',
        arguments: { watch_id: slowData.watchId },
      });
      expect(JSON.parse((cancelResp.content[0] as { text: string }).text).status).toBe('cancelled');

      // 6. 通过 codex_archive_session 归档新建会话并验证可取消归档恢复
      const archiveResp = await client.callTool({
        name: 'codex_archive_session',
        arguments: { thread_id: createdThreadId },
      });
      expect(archiveResp.isError).not.toBe(true);
      const archiveData = JSON.parse((archiveResp.content[0] as { text: string }).text);
      expect(archiveData.threadId).toBe(createdThreadId);
      expect(archiveData.action).toBe('archive');
      expect(archiveData.archived).toBe(true);
      expect(archiveData.attempts).toBe(1);

      const unarchiveResp = await client.callTool({
        name: 'codex_archive_session',
        arguments: { thread_id: createdThreadId, unarchive: true },
      });
      expect(unarchiveResp.isError).not.toBe(true);
      const unarchiveData = JSON.parse((unarchiveResp.content[0] as { text: string }).text);
      expect(unarchiveData.action).toBe('unarchive');
      expect(unarchiveData.archived).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('独立 CLI codex-session-watch 支持 Antigravity 后台任务一次命令完成 queue + 原生监听回传', async () => {
    const { codexHome, threadId, fakeCodexPath } = setupMockCodexEnv();
    const cliEntry = path.resolve(process.cwd(), 'dist', 'cli-watch.js');
    expect(fs.existsSync(cliEntry)).toBe(true);

    const { stdout } = await execFileAsync(
      process.execPath,
      [cliEntry, '--thread', threadId, '--message', 'CLI后台任务测试', '--timeout', '10'],
      {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          CODEX_BIN: fakeCodexPath,
        },
      },
    );

    const parsed = JSON.parse(stdout);
    expect(parsed.status).toBe('completed');
    expect(parsed.threadId).toBe(threadId);
    expect(parsed.lastAgentMessage).toBe('Codex已保留原会话并回复: CLI后台任务测试');
  });
});
