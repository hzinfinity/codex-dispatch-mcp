import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDesktopVisibleSession } from '../src/codex-app-server.js';
import { buildDesktopVisibilityHint, loadSessionNameMap } from '../src/session-locator.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('createDesktopVisibleSession (app-server --stdio)', () => {
  it('能够通过 initialize -> thread/start -> thread/name/set -> turn/start 创建 Desktop 可见会话并写入分组提示', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-srv-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions');
    const dayDir = path.join(sessionsDir, '2026', '11', '28');
    const workDir = path.join(rootDir, 'repo', 'opt-wt');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // 写入模拟 .codex-global-state.json 测试项目分组提示
    fs.writeFileSync(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          p1: {
            id: 'p1',
            name: 'my-repo',
            rootPaths: [path.join(rootDir, 'repo')],
          },
        },
      }),
      'utf8',
    );

    const tid = '01a21e09-b1ba-7081-a3bb-5a0ded355b49';
    const rolloutFile = path.join(dayDir, `rollout-2026-11-28T01-25-00-${tid}.jsonl`);
    const fakeAppServer = path.join(rootDir, 'fake-app-server.mjs');
    fs.writeFileSync(
      fakeAppServer,
      `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] !== 'app-server' || args[1] !== '--stdio') {
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    if (msg.params?.clientInfo?.name !== 'codex_vscode') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'must be codex_vscode' } }));
      return;
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock' } }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: ${JSON.stringify(tid)}, source: 'vscode', path: ${JSON.stringify(rolloutFile)} } }
    }));
  } else if (msg.method === 'thread/name/set') {
    fs.appendFileSync(
      ${JSON.stringify(path.join(codexHome, 'session_index.jsonl'))},
      JSON.stringify({ id: msg.params.threadId, thread_name: msg.params.name }) + '\\n',
      'utf8'
    );
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'turn/start') {
    fs.writeFileSync(
      ${JSON.stringify(rolloutFile)},
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: ${JSON.stringify(tid)}, source: 'vscode', cwd: ${JSON.stringify(workDir)} } }) + '\\n',
      'utf8'
    );
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1' } } }));
    setTimeout(() => {
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'agentMessage', text: 'READY' } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }));
    }, 20);
  }
});
`,
      'utf8',
    );

    const res = await createDesktopVisibleSession(
      { cwd: workDir, name: 'DEV: 测试分组会话', sandbox: 'read-only' },
      sessionsDir,
      fakeAppServer,
    );

    expect(res.threadId).toBe(tid);
    expect(res.name).toBe('DEV: 测试分组会话');
    expect(res.source).toBe('vscode');
    expect(res.desktopVisible).toBe(true);
    expect(res.initialReply).toBe('READY');
    expect(res.desktopVisibilityHint).toContain('my-repo');

    const nameMap = loadSessionNameMap(codexHome);
    expect(nameMap.get(tid)).toBe('DEV: 测试分组会话');

    const outsideHint = buildDesktopVisibilityHint(codexHome, path.join(rootDir, 'other-dir'));
    expect(outsideHint).toContain('尚未匹配到 Desktop 左侧项目列表');
  });

  it('app-server 返回 turn/completed status=failed 时明确抛出异常', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-err-'));
    tempDirs.push(rootDir);
    const sessionsDir = path.join(rootDir, 'sessions');
    const workDir = path.join(rootDir, 'wt');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const fakeAppServer = path.join(rootDir, 'fake-app-fail.mjs');
    fs.writeFileSync(
      fakeAppServer,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: '01a21e09-b1ba-7081-a3bb-5a0ded355b49' } } }));
  } else if (msg.method === 'turn/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'auth error' } } } }));
  }
});
`,
      'utf8',
    );

    await expect(
      createDesktopVisibleSession({ cwd: workDir }, sessionsDir, fakeAppServer),
    ).rejects.toThrow('auth error');
  });

  it('传入 projectCwd 与 worktree cwd 分离时，将 projectCwd 写入 thread/start.cwd 并自动把 worktree 注入 writableRoots', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-proj-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions');
    const dayDir = path.join(sessionsDir, '2026', '11', '28');
    const projectRoot = path.join(rootDir, 'main-proj');
    const worktreeDir = path.join(rootDir, 'opt-worktrees', 'dev_opt_gateway');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          p1: { id: 'p1', name: 'main-proj', rootPaths: [projectRoot] },
        },
      }),
      'utf8',
    );

    const tid = '01a21e09-b1ba-7081-a3bb-5a0ded355c00';
    const rolloutFile = path.join(dayDir, `rollout-2026-11-28T02-00-00-${tid}.jsonl`);
    const captureFile = path.join(rootDir, 'captured-rpc.json');
    const fakeAppServer = path.join(rootDir, 'fake-app-proj.mjs');
    fs.writeFileSync(
      fakeAppServer,
      `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const captured = {};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/start') {
    captured.threadStart = msg.params;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: ${JSON.stringify(tid)}, source: 'vscode', path: ${JSON.stringify(rolloutFile)} } }
    }));
  } else if (msg.method === 'thread/name/set') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'turn/start') {
    captured.turnStart = msg.params;
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(captured, null, 2), 'utf8');
    fs.writeFileSync(
      ${JSON.stringify(rolloutFile)},
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: ${JSON.stringify(tid)}, cwd: msg.params.cwd || ${JSON.stringify(projectRoot)} } }) + '\\n',
      'utf8',
    );
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }));
  }
});
`,
      'utf8',
    );

    const res = await createDesktopVisibleSession(
      {
        cwd: worktreeDir,
        projectCwd: projectRoot,
        name: 'Wave2 M4: gateway',
      },
      sessionsDir,
      fakeAppServer,
    );

    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    expect(captured.threadStart.cwd).toBe(projectRoot);
    expect(captured.threadStart.config.sandbox_workspace_write.writable_roots).toEqual([worktreeDir]);
    expect(captured.turnStart.sandboxPolicy).toEqual({
      type: 'workspaceWrite',
      writableRoots: [worktreeDir],
    });
    expect(res.cwd).toBe(worktreeDir);
    expect(res.projectCwd).toBe(projectRoot);
    expect(res.projectCwdAutoDetected).toBe(false);
    expect(res.writableRoots).toEqual([worktreeDir]);
    expect(res.desktopVisibilityHint).toContain('main-proj');
  });

  it('未传 projectCwd 时能够通过 git worktree 自动反查主仓库并匹配 Desktop 已注册项目根', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-autowt-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions');
    const dayDir = path.join(sessionsDir, '2026', '11', '28');
    const mainRepo = path.join(rootDir, 'desktop-root', 'my-game-repo');
    const worktreeDir = path.join(rootDir, 'opt-worktrees', 'feat-branch');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.mkdirSync(mainRepo, { recursive: true });

    // 初始化真实 git 主仓库并新建外部独立 git worktree
    execFileSync('git', ['init'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'tester'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: mainRepo, windowsHide: true });
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-branch', worktreeDir], {
      cwd: mainRepo,
      windowsHide: true,
    });

    // 把主仓库注册到模拟 .codex-global-state.json
    fs.writeFileSync(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          p1: { id: 'p1', name: 'my-game-repo', rootPaths: [mainRepo] },
        },
      }),
      'utf8',
    );

    const tid = '01a21e09-b1ba-7081-a3bb-5a0ded355d11';
    const rolloutFile = path.join(dayDir, `rollout-2026-11-28T02-50-00-${tid}.jsonl`);
    const captureFile = path.join(rootDir, 'captured-auto.json');
    const fakeAppServer = path.join(rootDir, 'fake-app-auto.mjs');
    fs.writeFileSync(
      fakeAppServer,
      `
import fs from 'node:fs';
import readline from 'node:readline';

const captured = {};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/start') {
    captured.threadStart = msg.params;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: ${JSON.stringify(tid)}, source: 'vscode', path: ${JSON.stringify(rolloutFile)} } }
    }));
  } else if (msg.method === 'turn/start') {
    captured.turnStart = msg.params;
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(captured, null, 2), 'utf8');
    fs.writeFileSync(
      ${JSON.stringify(rolloutFile)},
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: ${JSON.stringify(tid)}, cwd: ${JSON.stringify(mainRepo)} } }) + '\\n',
      'utf8',
    );
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }));
  }
});
`,
      'utf8',
    );

    const res = await createDesktopVisibleSession(
      { cwd: worktreeDir },
      sessionsDir,
      fakeAppServer,
    );

    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    expect(captured.threadStart.cwd).toBe(mainRepo);
    expect(captured.threadStart.config.sandbox_workspace_write.writable_roots).toEqual([worktreeDir]);
    expect(res.cwd).toBe(worktreeDir);
    expect(res.projectCwd).toBe(mainRepo);
    expect(res.projectCwdAutoDetected).toBe(true);
    expect(res.writableRoots).toEqual([worktreeDir]);
    expect(res.desktopVisibilityHint).toContain('my-game-repo');
  });
});
