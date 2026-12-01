import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { SessionRolloutInfo } from './types.js';

/**
 * 标准 rollout 文件名中的 Thread ID 正则（支持追加 _segment 分片后缀）
 * 示例：rollout-2026-11-26T03-07-21-01a19c16-50f8-77d3-adc3-ea55814141f9_01a2141a-f8d7-7d72-8c4a-72e59675df67.jsonl
 */
const ROLLOUT_FILENAME_RE =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:_[^.]+)?\.jsonl$/i;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_CHUNK_BYTES = 8192;
// 新版 Codex 首行 session_meta 可能内嵌较长的 base_instructions（可达几十 KB），设上限避免扫描整个大文件
const HEADER_MAX_BYTES = 256 * 1024;

interface RawFileEntry {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  threadId?: string;
}

/**
 * 增量读取文件首行 session_meta（按 8KB 分块直到首个换行符，上限 256KB，避免读取几十 MB 的大文件）
 */
function readSessionMetaHeader(filePath: string): { threadId?: string; cwd?: string; createdAt?: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunks: Buffer[] = [];
    let totalRead = 0;

    while (totalRead < HEADER_MAX_BYTES) {
      const toRead = Math.min(HEADER_CHUNK_BYTES, HEADER_MAX_BYTES - totalRead);
      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, totalRead);
      if (bytesRead <= 0) {
        break;
      }
      const slice = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
      const newlineIdx = slice.indexOf(0x0a);
      if (newlineIdx !== -1) {
        chunks.push(slice.subarray(0, newlineIdx));
        break;
      }
      chunks.push(slice);
      totalRead += bytesRead;
    }

    if (chunks.length === 0) {
      return {};
    }
    const firstLine = Buffer.concat(chunks).toString('utf8').trim();
    if (!firstLine) {
      return {};
    }
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    if (parsed.type !== 'session_meta' || !parsed.payload || typeof parsed.payload !== 'object') {
      return {};
    }
    const payload = parsed.payload as Record<string, unknown>;
    const threadId =
      (typeof payload.id === 'string' && payload.id) ||
      (typeof payload.session_id === 'string' && payload.session_id) ||
      undefined;
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
    const createdAt =
      (typeof payload.timestamp === 'string' && payload.timestamp) ||
      (typeof parsed.timestamp === 'string' && parsed.timestamp) ||
      undefined;
    return { threadId, cwd, createdAt };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

/**
 * 只读解析 `$CODEX_HOME/session_index.jsonl` 获取各会话标题映射（不读 SQLite）
 */
export function loadSessionNameMap(codexHome: string): Map<string, string> {
  const result = new Map<string, string>();
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(indexPath)) {
    return result;
  }

  try {
    const content = fs.readFileSync(indexPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
        const name = typeof obj.thread_name === 'string' ? obj.thread_name.trim() : '';
        if (id && name) {
          result.set(id, name);
        }
      } catch {
        // 忽略损坏单行
      }
    }
  } catch {
    // 忽略索引文件读取失败
  }

  return result;
}

/**
 * 归一化文件路径以便跨平台判断目录归属（解析符号链接如 macOS /var -> /private/var，Windows 下忽略大小写）
 */
function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    // 路径不存在或无法解析符号链接时回退到 path.resolve 结果
  }
  const trimmed = canonical.length > 3 ? canonical.replace(/[\\/]+$/, '') : canonical;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubPath(childPath: string, parentPath: string): boolean {
  const child = normalizePathForCompare(childPath);
  const parent = normalizePathForCompare(parentPath);
  if (child === parent) {
    return true;
  }
  const sep = parent.endsWith(path.sep) ? '' : path.sep;
  return child.startsWith(`${parent}${sep}`);
}

export interface DesktopLocalProject {
  id: string;
  name: string;
  rootPaths: string[];
}

interface SqliteStatementLike {
  all: (...params: unknown[]) => unknown[];
}

interface SqliteDatabaseLike {
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
}

type SqliteDatabaseCtor = new (
  location: string,
  options?: { readOnly?: boolean; timeout?: number },
) => SqliteDatabaseLike;

let cachedSqliteCtor: SqliteDatabaseCtor | null | undefined;

/**
 * 惰性探测当前 Node 运行时是否内置 node:sqlite（Node 22.5+ / Node 24 原生提供，零额外依赖）
 */
function getNodeSqliteCtor(): SqliteDatabaseCtor | null {
  if (cachedSqliteCtor !== undefined) {
    return cachedSqliteCtor;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as { DatabaseSync?: SqliteDatabaseCtor };
    cachedSqliteCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

/**
 * 严格只读执行 SQLite 查询：优先使用 Node 内置 node:sqlite，低版本 Node 回退到系统 sqlite3 -readonly CLI
 */
function querySqliteRowsReadOnly(dbPath: string, sql: string): Array<Record<string, unknown>> | undefined {
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }

  const DatabaseSync = getNodeSqliteCtor();
  if (DatabaseSync) {
    let db: SqliteDatabaseLike | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const rows = db.prepare(sql).all();
      return Array.isArray(rows)
        ? rows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'))
        : [];
    } catch {
      return undefined;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // 忽略关闭句柄异常
        }
      }
    }
  }

  // Node 20 等无 node:sqlite 环境的只读兜底
  try {
    const raw = execFileSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'))
      : [];
  } catch {
    return undefined;
  }
}

/**
 * 解析 Codex Desktop `local-projects` 键值对象为统一项目列表
 */
function parseLocalProjectsRecord(localProjects: unknown): DesktopLocalProject[] {
  if (!localProjects || typeof localProjects !== 'object') {
    return [];
  }

  const list: DesktopLocalProject[] = [];
  for (const [key, entry] of Object.entries(localProjects as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const proj = entry as Record<string, unknown>;
    const id = typeof proj.id === 'string' && proj.id.trim() ? proj.id.trim() : key;
    const name = typeof proj.name === 'string' && proj.name.trim() ? proj.name.trim() : '已配置项目';
    const rootPaths = Array.isArray(proj.rootPaths)
      ? proj.rootPaths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    if (rootPaths.length > 0) {
      list.push({ id, name, rootPaths });
    }
  }
  return list;
}

/**
 * 1) 新版 Codex Desktop 首选：只读解析 `$CODEX_HOME/.codex-global-state.sqlite` 中 settings['local-projects']
 */
function loadProjectsFromGlobalStateSqlite(codexHome: string): DesktopLocalProject[] {
  const dbPath = path.join(codexHome, '.codex-global-state.sqlite');
  const rows = querySqliteRowsReadOnly(dbPath, "SELECT value FROM settings WHERE key = 'local-projects' LIMIT 1");
  if (!rows || rows.length === 0) {
    return [];
  }
  const rawValue = rows[0].value;
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return [];
  }
  try {
    return parseLocalProjectsRecord(JSON.parse(rawValue));
  } catch {
    return [];
  }
}

/**
 * 2) 新版 Codex Desktop 次选：只读解析最新版本号 `$CODEX_HOME/state_<N>.sqlite` 的 projects + project_roots 表
 */
function loadProjectsFromStateSqlite(codexHome: string): DesktopLocalProject[] {
  if (!fs.existsSync(codexHome)) {
    return [];
  }

  let stateFiles: Array<{ filePath: string; version: number }> = [];
  try {
    const entries = fs.readdirSync(codexHome, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = /^state_(\d+)\.sqlite$/i.exec(entry.name);
      if (match?.[1]) {
        stateFiles.push({
          filePath: path.join(codexHome, entry.name),
          version: Number.parseInt(match[1], 10),
        });
      }
    }
  } catch {
    return [];
  }

  stateFiles.sort((a, b) => b.version - a.version);
  for (const candidate of stateFiles) {
    const rows = querySqliteRowsReadOnly(
      candidate.filePath,
      'SELECT p.id AS id, p.name AS name, r.path AS rootPath FROM projects p INNER JOIN project_roots r ON r.project_id = p.id ORDER BY p.position ASC, r.position ASC',
    );
    if (!rows || rows.length === 0) {
      continue;
    }

    const grouped = new Map<string, DesktopLocalProject>();
    for (const row of rows) {
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : '';
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : '已配置项目';
      const rootPath = typeof row.rootPath === 'string' ? row.rootPath.trim() : '';
      if (!id || !rootPath) {
        continue;
      }
      const existing = grouped.get(id);
      if (existing) {
        if (!existing.rootPaths.includes(rootPath)) {
          existing.rootPaths.push(rootPath);
        }
      } else {
        grouped.set(id, { id, name, rootPaths: [rootPath] });
      }
    }

    if (grouped.size > 0) {
      return Array.from(grouped.values());
    }
  }

  return [];
}

/**
 * 3) 旧版 Codex Desktop 兜底：只读解析 `$CODEX_HOME/.codex-global-state.json` 中的 `local-projects`
 */
function loadProjectsFromGlobalStateJson(codexHome: string): DesktopLocalProject[] {
  const statePath = path.join(codexHome, '.codex-global-state.json');
  if (!fs.existsSync(statePath)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parseLocalProjectsRecord(parsed['local-projects']);
  } catch {
    return [];
  }
}

/**
 * 只读加载 Codex Desktop 已注册项目列表（严禁写入任何桌面私有状态）：
 * 优先读取新版 `.codex-global-state.sqlite` 与 `state_*.sqlite`，无结果时兼容回退旧版 `.codex-global-state.json`
 */
export function loadDesktopLocalProjects(codexHome: string): DesktopLocalProject[] {
  const fromGlobalSqlite = loadProjectsFromGlobalStateSqlite(codexHome);
  if (fromGlobalSqlite.length > 0) {
    return fromGlobalSqlite;
  }

  const fromStateSqlite = loadProjectsFromStateSqlite(codexHome);
  if (fromStateSqlite.length > 0) {
    return fromStateSqlite;
  }

  return loadProjectsFromGlobalStateJson(codexHome);
}

/**
 * 若 targetDir 是某个 Git 主仓库或独立 git worktree，解析出其主仓库根目录
 */
export function resolveGitMainRepoRoot(targetDir: string): string | undefined {
  try {
    const rawCommonDir = execFileSync('git', ['-C', targetDir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (!rawCommonDir) {
      return undefined;
    }
    const resolvedCommonDir = path.resolve(targetDir, rawCommonDir);
    if (path.basename(resolvedCommonDir).toLowerCase() !== '.git') {
      return undefined;
    }
    return path.dirname(resolvedCommonDir);
  } catch {
    return undefined;
  }
}

function findBestDesktopProjectMatch(
  candidatePath: string,
  projects: DesktopLocalProject[],
): { projectCwd: string; projectName: string } | undefined {
  let best: { projectCwd: string; projectName: string; normLen: number } | undefined;

  for (const proj of projects) {
    for (const rawRoot of proj.rootPaths) {
      const resolvedRoot = path.resolve(rawRoot);
      if (!fs.existsSync(resolvedRoot)) {
        continue;
      }
      if (isSameOrSubPath(candidatePath, resolvedRoot)) {
        const normLen = normalizePathForCompare(resolvedRoot).length;
        if (!best || normLen > best.normLen) {
          best = { projectCwd: resolvedRoot, projectName: proj.name, normLen };
        }
      }
    }
  }

  return best ? { projectCwd: best.projectCwd, projectName: best.projectName } : undefined;
}

/**
 * 防呆自动推断 Codex Desktop 项目根目录：
 * 1. 先检查 worktreeCwd 本身是否属于已添加的 Desktop 项目；
 * 2. 再通过 git worktree 反查主仓库根目录是否属于 Desktop 项目；
 * 3. 均未命中时若配置了 fallbackProjectCwd 则兜底返回。
 */
export function detectDesktopProjectRoot(
  codexHome: string,
  worktreeCwd: string,
  fallbackProjectCwd?: string,
): { projectCwd?: string; projectName?: string; reason?: string } {
  const projects = loadDesktopLocalProjects(codexHome);
  const resolvedWorktree = path.resolve(worktreeCwd);

  if (projects.length > 0) {
    const directMatch = findBestDesktopProjectMatch(resolvedWorktree, projects);
    if (directMatch) {
      return { ...directMatch, reason: 'matched_cwd' };
    }

    const mainRepoRoot = resolveGitMainRepoRoot(resolvedWorktree);
    if (mainRepoRoot) {
      const repoMatch = findBestDesktopProjectMatch(mainRepoRoot, projects);
      if (repoMatch) {
        return { ...repoMatch, reason: 'matched_git_worktree_main_repo' };
      }
    }
  }

  if (fallbackProjectCwd?.trim()) {
    const resolvedFallback = path.resolve(fallbackProjectCwd.trim());
    if (fs.existsSync(resolvedFallback) && fs.statSync(resolvedFallback).isDirectory()) {
      return { projectCwd: resolvedFallback, reason: 'env_default' };
    }
  }

  return {};
}

/**
 * 只读检查 Codex Desktop 已注册项目列表（兼容新版 SQLite 与旧版 JSON），
 * 生成 Codex Desktop 侧边栏分组归属提示（绝不修改或写入桌面私有状态）
 */
export function buildDesktopVisibilityHint(codexHome: string, cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const projects = loadDesktopLocalProjects(codexHome);
  if (projects.length === 0) {
    return `已以 source=vscode 创建并在 Codex Desktop 会话列表中可见；若未在左侧某个项目分组中看到，可在 codex_create_session 显式传入已在 Desktop 注册的主项目根 project_cwd，或在 Desktop 中添加目录 ${resolvedCwd}。`;
  }

  const matched = findBestDesktopProjectMatch(resolvedCwd, projects);
  if (matched) {
    return `已以 source=vscode 创建，将显示在 Codex Desktop 项目「${matched.projectName}」分组下。`;
  }

  return `已以 source=vscode 创建并在 Codex Desktop 会话列表中可见；因工作目录 (${resolvedCwd}) 尚未匹配到 Desktop 左侧项目列表，如需归入已有项目分组，请显式传入主仓库目录作为 project_cwd（切勿将临时 worktree 父目录添加为新项目）；若它本身是独立项目，可在 Desktop 中添加目录 ${resolvedCwd}。`;
}

/**
 * 从文件名提取 Thread ID（支持标准命名及兜底判断）
 */
export function extractThreadIdFromFilename(fileName: string): string | undefined {
  const match = ROLLOUT_FILENAME_RE.exec(fileName);
  if (match?.[1]) {
    return match[1].toLowerCase();
  }
  return undefined;
}

/**
 * 判断某个 rollout 文件名是否属于目标 Thread ID
 */
export function isRolloutFileForThread(fileName: string, threadId: string): boolean {
  if (!fileName.toLowerCase().endsWith('.jsonl')) {
    return false;
  }
  const normalizedTarget = threadId.trim().toLowerCase();
  const fromName = extractThreadIdFromFilename(fileName);
  if (fromName) {
    return fromName === normalizedTarget;
  }
  // 兼容非标准日期前缀但包含 -<threadId>.jsonl 或 -<threadId>_*.jsonl 的测试文件
  const lower = fileName.toLowerCase();
  return lower.includes(`-${normalizedTarget}.jsonl`) || lower.includes(`-${normalizedTarget}_`);
}

/**
 * 递归收集 sessions 目录下的全部 .jsonl 文件元数据（纯文件系统操作，不接触 SQLite）
 */
function walkJsonlFiles(dir: string, result: RawFileEntry[]): void {
  if (!fs.existsSync(dir)) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(fullPath, result);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) {
      continue;
    }
    try {
      const stat = fs.statSync(fullPath);
      result.push({
        filePath: fullPath,
        fileName: entry.name,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        threadId: extractThreadIdFromFilename(entry.name),
      });
    } catch {
      // 忽略并发删除或无权限文件
    }
  }
}

/**
 * 定位指定 Thread ID 当前最新活跃的 rollout JSONL 文件（自动适配多分片滚动）
 */
export function locateRolloutFile(sessionsDir: string, threadId: string): SessionRolloutInfo {
  const trimmed = threadId.trim();
  if (!trimmed) {
    throw new Error('thread_id 不能为空。');
  }
  if (!fs.existsSync(sessionsDir)) {
    throw new Error(`Codex sessions 目录不存在：${sessionsDir}（请检查 CODEX_HOME 配置）`);
  }

  const allFiles: RawFileEntry[] = [];
  walkJsonlFiles(sessionsDir, allFiles);

  // 第一轮：先通过文件名精确匹配
  let matched = allFiles.filter((item) => isRolloutFileForThread(item.fileName, trimmed));

  // 第二轮：若未命中且文件名未规范命名，按最近修改顺序对未知 threadId 的文件读首行 session_meta 兜底
  if (matched.length === 0) {
    const normalized = trimmed.toLowerCase();
    const candidates = allFiles
      .filter((item) => !item.threadId)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of candidates) {
      const meta = readSessionMetaHeader(item.filePath);
      if (meta.threadId?.toLowerCase() === normalized) {
        item.threadId = normalized;
        matched.push(item);
      }
    }
  }

  if (matched.length === 0) {
    const hint = UUID_RE.test(trimmed)
      ? `未在 ${sessionsDir} 中找到 Thread ID 为 ${trimmed} 的 rollout JSONL 文件。请确认该会话已在本地产生过对话记录，或检查 CODEX_HOME 是否正确。`
      : `未在 ${sessionsDir} 中找到匹配 "${trimmed}" 的 rollout JSONL 文件。当前仅支持按会话 Thread UUID 定位（可在 Codex 中查询或通过 codex_sessions 列出）。`;
    throw new Error(hint);
  }

  // 按最新修改时间降序，时间一致时按文件名降序（确保分片后缀更新的文件排在前）
  matched.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return b.fileName.localeCompare(a.fileName);
  });

  const latest = matched[0];
  const meta = readSessionMetaHeader(latest.filePath);
  const resolvedId = meta.threadId ?? latest.threadId ?? trimmed;
  const nameMap = loadSessionNameMap(path.dirname(sessionsDir));
  const name = nameMap.get(resolvedId.toLowerCase());

  return {
    threadId: resolvedId,
    ...(name ? { name } : {}),
    rolloutFile: latest.filePath,
    segmentCount: matched.length,
    sizeBytes: latest.sizeBytes,
    mtimeMs: latest.mtimeMs,
    updatedAt: new Date(latest.mtimeMs).toISOString(),
    createdAt: meta.createdAt,
    cwd: meta.cwd,
  };
}

/**
 * 扫描并列举本地 Codex 会话列表（按最新活跃时间倒序，纯文件系统扫描）
 */
export function listSessions(
  sessionsDir: string,
  options?: { limit?: number; threadIdPrefix?: string },
): SessionRolloutInfo[] {
  if (!fs.existsSync(sessionsDir)) {
    return [];
  }

  const allFiles: RawFileEntry[] = [];
  walkJsonlFiles(sessionsDir, allFiles);

  const prefix = options?.threadIdPrefix?.trim().toLowerCase();
  const grouped = new Map<string, RawFileEntry[]>();

  for (const file of allFiles) {
    let tid = file.threadId;
    if (!tid) {
      const meta = readSessionMetaHeader(file.filePath);
      tid = meta.threadId?.toLowerCase();
    }
    if (!tid) {
      continue;
    }
    if (prefix && !tid.startsWith(prefix)) {
      continue;
    }
    const bucket = grouped.get(tid);
    if (bucket) {
      bucket.push(file);
    } else {
      grouped.set(tid, [file]);
    }
  }

  const aggregated: Array<{ threadId: string; latest: RawFileEntry; segmentCount: number }> = [];
  for (const [threadId, entries] of grouped.entries()) {
    entries.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      return b.fileName.localeCompare(a.fileName);
    });
    aggregated.push({
      threadId,
      latest: entries[0],
      segmentCount: entries.length,
    });
  }

  aggregated.sort((a, b) => b.latest.mtimeMs - a.latest.mtimeMs);

  const nameMap = loadSessionNameMap(path.dirname(sessionsDir));
  const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));

  return aggregated.slice(0, limit).map(({ threadId, latest, segmentCount }) => {
    const meta = readSessionMetaHeader(latest.filePath);
    const resolvedId = meta.threadId ?? threadId;
    const name = nameMap.get(resolvedId.toLowerCase());
    return {
      threadId: resolvedId,
      ...(name ? { name } : {}),
      rolloutFile: latest.filePath,
      segmentCount,
      sizeBytes: latest.sizeBytes,
      mtimeMs: latest.mtimeMs,
      updatedAt: new Date(latest.mtimeMs).toISOString(),
      createdAt: meta.createdAt,
      cwd: meta.cwd,
    };
  });
}
