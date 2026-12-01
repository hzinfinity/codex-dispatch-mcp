import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDefaultInitPrompt,
  createDesktopVisibleSession,
  deriveSessionTitle,
  setCodexThreadName,
} from '../src/codex-app-server.js';
import {
  buildDesktopVisibilityHint,
  detectDesktopProjectRoot,
  listSessions,
  loadDesktopLocalProjects,
  loadSessionNameMap,
} from '../src/session-locator.js';

const require = createRequire(import.meta.url);
function createTempSqliteDb(dbPath: string, statements: string[]): boolean {
  try {
    const mod = require('node:sqlite') as {
      DatabaseSync?: new (location: string) => { exec: (sql: string) => void; close: () => void };
    };
    if (typeof mod?.DatabaseSync === 'function') {
      const db = new mod.DatabaseSync(dbPath);
      try {
        for (const sql of statements) {
          db.exec(sql);
        }
      } finally {
        db.close();
      }
      return true;
    }
  } catch {
    // 无 node:sqlite 时尝试 sqlite3 CLI
  }
  try {
    execFileSync('sqlite3', [dbPath, statements.join(';\n')], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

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
    expect(captured.turnStart.input).toEqual([
      { type: 'text', text: '任务初始化：Wave2 M4: gateway。请仅回复 READY。' },
    ]);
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

  it('能够正确解析超过 8KB 的首行 session_meta（含长 base_instructions）并提取 cwd', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-meta-'));
    tempDirs.push(rootDir);

    const sessionsDir = path.join(rootDir, 'sessions');
    const dayDir = path.join(sessionsDir, '2026', '11', '29');
    fs.mkdirSync(dayDir, { recursive: true });

    const tid = '01a222fd-790b-79a1-ad96-565ffb1c5592';
    const expectedCwd = '/tmp/example-project';
    const rolloutFile = path.join(dayDir, `rollout-2026-11-29T00-30-00-${tid}.jsonl`);
    const largeHeader = JSON.stringify({
      timestamp: '2026-11-28T16:30:00.000Z',
      type: 'session_meta',
      payload: {
        id: tid,
        cwd: expectedCwd,
        base_instructions: { text: '指令内容'.repeat(8000) },
      },
    });
    expect(Buffer.byteLength(largeHeader, 'utf8')).toBeGreaterThan(24 * 1024);

    fs.writeFileSync(rolloutFile, `${largeHeader}\n`, 'utf8');

    const sessions = listSessions(sessionsDir, { limit: 5 });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].threadId).toBe(tid);
    expect(sessions[0].cwd).toBe(expectedCwd);
  });

  it('优先只读解析新版 .codex-global-state.sqlite（覆盖过期 .codex-global-state.json）并自动命中 worktree 主项目', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sqlite-proj-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    const mainRepo = path.join(rootDir, 'CultivationCat');
    const worktreeDir = path.join(rootDir, 'CultivationCat-wt', 'p1-core');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(mainRepo, { recursive: true });

    // 初始化主仓库并创建同级 *-wt 目录下的独立 worktree
    execFileSync('git', ['init'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'tester'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: mainRepo, windowsHide: true });
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, windowsHide: true });
    execFileSync('git', ['worktree', 'add', '-b', 'p1-core', worktreeDir], {
      cwd: mainRepo,
      windowsHide: true,
    });

    // 模拟过期的 .codex-global-state.json（不含新项目 CultivationCat）
    const oldProj = path.join(rootDir, 'OldProject');
    fs.mkdirSync(oldProj, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          old1: { id: 'old1', name: 'OldProject', rootPaths: [oldProj] },
        },
      }),
      'utf8',
    );

    // 写入新版 .codex-global-state.sqlite（含新项目 猫王成长记）
    const payloadJson = JSON.stringify({
      new1: { id: 'new1', name: '猫王成长记', rootPaths: [mainRepo] },
    }).replace(/'/g, "''");
    const dbReady = createTempSqliteDb(path.join(codexHome, '.codex-global-state.sqlite'), [
      'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      `INSERT INTO settings (key, value) VALUES ('local-projects', '${payloadJson}')`,
    ]);
    expect(dbReady).toBe(true);

    const projects = loadDesktopLocalProjects(codexHome);
    expect(projects).toEqual([{ id: 'new1', name: '猫王成长记', rootPaths: [mainRepo] }]);

    const detected = detectDesktopProjectRoot(codexHome, worktreeDir);
    expect(detected.projectCwd).toBe(mainRepo);
    expect(detected.projectName).toBe('猫王成长记');
    expect(detected.reason).toBe('matched_git_worktree_main_repo');

    const hint = buildDesktopVisibilityHint(codexHome, detected.projectCwd!);
    expect(hint).toContain('猫王成长记');
  });

  it('无 .codex-global-state.sqlite 时可兜底读取最新 state_<N>.sqlite 的 projects + project_roots 表', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-state-sqlite-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    const repoA = path.join(rootDir, 'repo-a');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(repoA, { recursive: true });

    const escapedRepoA = repoA.replace(/'/g, "''");
    const dbReady = createTempSqliteDb(path.join(codexHome, 'state_5.sqlite'), [
      'CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL)',
      'CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL)',
      "INSERT INTO projects (id, name, position) VALUES ('proj-5', '新版本项目', 0)",
      `INSERT INTO project_roots (project_id, position, path) VALUES ('proj-5', 0, '${escapedRepoA}')`,
    ]);
    expect(dbReady).toBe(true);

    const projects = loadDesktopLocalProjects(codexHome);
    expect(projects).toEqual([{ id: 'proj-5', name: '新版本项目', rootPaths: [repoA] }]);

    const outsideDir = path.join(rootDir, 'unregistered-wt', 'branch-1');
    fs.mkdirSync(outsideDir, { recursive: true });
    const hint = buildDesktopVisibilityHint(codexHome, outsideDir);
    expect(hint).toContain('切勿将临时 worktree 父目录添加为新项目');
    expect(hint).toContain(outsideDir);
  });

  it('标题提炼与兜底命名：未传 name 时从 initPrompt 自动提炼标题，并支持通过 setCodexThreadName 独立补设标题', async () => {
    expect(deriveSessionTitle('Session initialized. Reply with READY only.')).toBeUndefined();
    expect(deriveSessionTitle('任务初始化：已有标题。请仅回复 READY。')).toBeUndefined();
    expect(deriveSessionTitle('  ## 排查游戏页面长时间挂机内存占用过高问题  \n第二行细节')).toBe(
      '排查游戏页面长时间挂机内存占用过高问题',
    );
    expect(deriveSessionTitle('一'.repeat(45), 10)).toBe(`${'一'.repeat(10)}…`);
    expect(buildDefaultInitPrompt('排查内存')).toBe('任务初始化：排查内存。请仅回复 READY。');

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-title-'));
    tempDirs.push(rootDir);
    const codexHome = path.join(rootDir, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions');
    const dayDir = path.join(sessionsDir, '2026', '12', '01');
    const workDir = path.join(rootDir, 'repo');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const tid = '01a23100-b1ba-7081-a3bb-5a0ded355e22';
    const rolloutFile = path.join(dayDir, `rollout-2026-12-01T16-00-00-${tid}.jsonl`);
    const renameLogFile = path.join(rootDir, 'rename-log.json');
    const fakeAppServer = path.join(rootDir, 'fake-app-title.mjs');
    fs.writeFileSync(
      fakeAppServer,
      `
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = ${JSON.stringify(renameLogFile)};
const recordRename = (params) => {
  const arr = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  arr.push(params);
  fs.writeFileSync(logFile, JSON.stringify(arr), 'utf8');
};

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
      result: { thread: { id: ${JSON.stringify(tid)}, source: 'vscode', path: ${JSON.stringify(rolloutFile)} } }
    }));
  } else if (msg.method === 'thread/name/set') {
    recordRename(msg.params);
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'turn/start') {
    fs.writeFileSync(
      ${JSON.stringify(rolloutFile)},
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: ${JSON.stringify(tid)}, cwd: ${JSON.stringify(workDir)} } }) + '\\n',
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
      { cwd: workDir, initPrompt: '# 优化符轩绘制手感与落笔延迟\n请先仅回复 READY' },
      sessionsDir,
      fakeAppServer,
    );
    expect(res.name).toBe('优化符轩绘制手感与落笔延迟');

    await setCodexThreadName(tid, '手动补设任务标题', {
      cwd: workDir,
      customCodexBin: fakeAppServer,
    });

    const recorded = JSON.parse(fs.readFileSync(renameLogFile, 'utf8'));
    expect(recorded).toEqual([
      { threadId: tid, name: '优化符轩绘制手感与落笔延迟' },
      { threadId: tid, name: '手动补设任务标题' },
    ]);
  });
});

describe('archiveCodexSession (app-server --stdio)', () => {
  it('能够通过 thread/archive 归档会话并通过 thread/unarchive 恢复', async () => {
    const { archiveCodexSession } = await import('../src/codex-app-server.js');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-archive-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const tid = '01a21e09-b1ba-7081-a3bb-5a0ded355e01';
    const archivedPath = path.join(codexHome, 'archived_sessions', `rollout-${tid}.jsonl`);
    const activePath = path.join(codexHome, 'sessions', '2026', '11', '30', `rollout-${tid}.jsonl`);

    const fakeAppServer = path.join(rootDir, 'fake-app-archive.mjs');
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
  } else if (msg.method === 'thread/archive') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId, path: ${JSON.stringify(archivedPath)} } } }));
  } else if (msg.method === 'thread/unarchive') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId, path: ${JSON.stringify(activePath)} } } }));
  }
});
`,
      'utf8',
    );

    const archivedRes = await archiveCodexSession({ threadId: tid }, codexHome, fakeAppServer);
    expect(archivedRes.threadId).toBe(tid);
    expect(archivedRes.action).toBe('archive');
    expect(archivedRes.archived).toBe(true);
    expect(archivedRes.attempts).toBe(1);
    expect(archivedRes.rolloutFile).toBe(archivedPath);

    const unarchivedRes = await archiveCodexSession({ threadId: tid, unarchive: true }, codexHome, fakeAppServer);
    expect(unarchivedRes.threadId).toBe(tid);
    expect(unarchivedRes.action).toBe('unarchive');
    expect(unarchivedRes.archived).toBe(false);
    expect(unarchivedRes.attempts).toBe(1);
    expect(unarchivedRes.rolloutFile).toBe(activePath);
  });

  it('遇到 Windows 瞬态文件锁错误时自动重试并成功；持续被占用时抛出桌面提示错误', async () => {
    const { archiveCodexSession } = await import('../src/codex-app-server.js');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-archive-retry-'));
    tempDirs.push(rootDir);

    const codexHome = path.join(rootDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const countFile = path.join(rootDir, 'attempts.txt');
    const tid = '01a21e09-b1ba-7081-a3bb-5a0ded355e02';

    const fakeFlaky = path.join(rootDir, 'fake-app-flaky.mjs');
    fs.writeFileSync(
      fakeFlaky,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const countFile = ${JSON.stringify(countFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/archive') {
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
    const next = prev + 1;
    fs.writeFileSync(countFile, String(next), 'utf8');
    if (next < 2) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'os error 32: sharing violation' } }));
    } else {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    }
  }
});
`,
      'utf8',
    );

    const retryOk = await archiveCodexSession({ threadId: tid }, codexHome, fakeFlaky);
    expect(retryOk.archived).toBe(true);
    expect(retryOk.attempts).toBe(2);

    const fakeAlwaysLocked = path.join(rootDir, 'fake-app-locked.mjs');
    fs.writeFileSync(
      fakeAlwaysLocked,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/archive') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'being used by another process' } }));
  }
});
`,
      'utf8',
    );

    await expect(archiveCodexSession({ threadId: tid }, codexHome, fakeAlwaysLocked)).rejects.toThrow('Codex Desktop');
  });
});
