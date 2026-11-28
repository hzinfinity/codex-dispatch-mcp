import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionRolloutInfo } from './types.js';

/**
 * 标准 rollout 文件名中的 Thread ID 正则（支持追加 _segment 分片后缀）
 * 示例：rollout-2026-11-26T03-07-21-01a19c16-50f8-77d3-adc3-ea55814141f9_01a2141a-f8d7-7d72-8c4a-72e59675df67.jsonl
 */
const ROLLOUT_FILENAME_RE =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:_[^.]+)?\.jsonl$/i;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_READ_BYTES = 8192;

interface RawFileEntry {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  threadId?: string;
}

/**
 * 仅读取文件头部前 8KB 并解析首行 session_meta（避免读取几十 MB 的大文件）
 */
function readSessionMetaHeader(filePath: string): { threadId?: string; cwd?: string; createdAt?: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, HEADER_READ_BYTES, 0);
    if (bytesRead <= 0) {
      return {};
    }
    const text = buffer.toString('utf8', 0, bytesRead);
    const newlineIdx = text.indexOf('\n');
    const firstLine = (newlineIdx === -1 ? text : text.slice(0, newlineIdx)).trim();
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
 * 归一化文件路径以便跨平台判断目录归属（Windows 下忽略大小写）
 */
function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trimmed = resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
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

/**
 * 只读解析 `$CODEX_HOME/.codex-global-state.json` 中的 `local-projects` 列表
 */
export function loadDesktopLocalProjects(codexHome: string): DesktopLocalProject[] {
  const statePath = path.join(codexHome, '.codex-global-state.json');
  if (!fs.existsSync(statePath)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const localProjects =
      parsed['local-projects'] && typeof parsed['local-projects'] === 'object'
        ? (parsed['local-projects'] as Record<string, unknown>)
        : undefined;
    if (!localProjects) {
      return [];
    }

    const list: DesktopLocalProject[] = [];
    for (const [key, entry] of Object.entries(localProjects)) {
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
  } catch {
    return [];
  }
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
 * 只读检查 `$CODEX_HOME/.codex-global-state.json` 中的 `local-projects`，
 * 生成 Codex Desktop 侧边栏分组归属提示（绝不修改或写入桌面私有状态）
 */
export function buildDesktopVisibilityHint(codexHome: string, cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const projects = loadDesktopLocalProjects(codexHome);
  if (projects.length === 0) {
    return `已以 source=vscode 创建并在 Codex Desktop 会话列表中可见；若未在左侧某个项目分组中看到，可在 codex_create_session 传入 project_cwd 或在 Desktop 添加目录 ${path.dirname(resolvedCwd)}。`;
  }

  const matched = findBestDesktopProjectMatch(resolvedCwd, projects);
  if (matched) {
    return `已以 source=vscode 创建，将显示在 Codex Desktop 项目「${matched.projectName}」分组下。`;
  }

  return `已以 source=vscode 创建并在 Codex Desktop 会话列表中可见；因工作目录 (${resolvedCwd}) 尚未匹配到 Desktop 左侧项目列表，如需按项目分组围观，可传入已注册的 project_cwd 或在 Desktop 中添加目录 ${path.dirname(resolvedCwd)}。`;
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
