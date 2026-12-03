/**
 * Antigravity（Google 的 AI IDE，内部代号 jetski）的用量。
 *
 * 本机把每一步的 token 用量写成 JSONL，不需要联网也不需要账号授权：
 *   <dataRoot>/brain/<cascadeId>/.system_generated/logs/transcript.jsonl
 *
 * 会话的标题、所属项目和 workspace 路径不在 transcript 里，而在同级的
 * conversation_summaries.db（SQLite，列 conversation_id/title/project_id/
 * workspace_uris）。两份数据靠 cascadeId 关联。
 *
 * 这里刻意不写死任何盘符或用户名：路径一律由 homedir / APPDATA / LOCALAPPDATA
 * 推导，找不到就返回 available:false，让上层安静地少一个来源，而不是报错。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export const SOURCE_ID = 'antigravity';
export const SOURCE_LABEL = '反重力';

/** 候选数据根，按可能性排序；只取第一个真的有会话的。 */
export function candidateRoots() {
  const roots = [];
  const home = homedir();
  roots.push(join(home, '.gemini', 'antigravity'));
  if (process.platform === 'win32') {
    for (const env of ['APPDATA', 'LOCALAPPDATA']) {
      const base = process.env[env];
      if (base === undefined) continue;
      roots.push(join(base, 'Antigravity'));
      roots.push(join(base, 'antigravity'));
    }
  } else {
    roots.push(join(home, 'Library', 'Application Support', 'Antigravity'));
    roots.push(join(home, '.config', 'Antigravity'));
  }
  return [...new Set(roots)];
}

/** 一个有 brain 目录且至少一个会话可读的根才算“装了并用过”。 */
export function discoverRoot() {
  for (const root of candidateRoots()) {
    if (!existsSync(join(root, 'brain'))) continue;
    let entries;
    try {
      entries = readdirSync(join(root, 'brain'), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (existsSync(transcriptPath(root, entry.name))) return root;
    }
  }
  return null;
}

function transcriptPath(root, cascadeId) {
  return join(root, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
}

/** 兼容 Windows / POSIX 的 file:// URI 转本地路径。 */
function uriToPath(uri) {
  let text = String(uri);
  if (text.startsWith('file://')) text = text.slice(7);
  text = text.replace(/^\/([A-Za-z])%3A/i, '$1:').replace(/^\/([A-Za-z]):/, '$1:');
  try {
    return decodeURIComponent(text).replace(/\//g, '\\');
  } catch {
    return text.replace(/\//g, '\\');
  }
}

/** project_id → 项目名，读 ~/.gemini/config/projects/<id>.json。 */
function readProjectNames(root) {
  const names = new Map();
  const dir = join(root, '..', 'config', 'projects');
  if (!existsSync(dir)) return names;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (typeof parsed?.id === 'string' && typeof parsed?.name === 'string') {
        names.set(parsed.id, parsed.name);
      }
    } catch {
      // 单个项目文件坏掉不影响其它项目。
    }
  }
  return names;
}

/** 会话元数据：标题、项目、workspace。读不到就返回空表。 */
function readSummaries(root) {
  const map = new Map();
  const file = join(root, 'conversation_summaries.db');
  if (!existsSync(file)) return map;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT conversation_id, title, project_id, workspace_uris FROM conversation_summaries').all();
    for (const row of rows) {
      let workspace = '';
      try {
        const uris = JSON.parse(row.workspace_uris ?? '[]');
        if (Array.isArray(uris) && uris.length > 0) workspace = uriToPath(uris[0]);
      } catch {
        // 没有 workspace 字段就留空。
      }
      map.set(row.conversation_id, {
        title: typeof row.title === 'string' && row.title !== '' ? row.title : '',
        projectId: typeof row.project_id === 'string' ? row.project_id : '',
        workspace,
      });
    }
  } catch {
    // 库被占用或版本不符：没有标题也不影响算用量。
  } finally {
    try { db?.close(); } catch { /* 忽略 */ }
  }
  return map;
}

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * 汇总所有会话。
 *
 * 只读 transcript.jsonl：同目录的 transcript_full.jsonl 与 chunks/ 是同一份
 * 内容的副本，一起读会把用量算成两三倍。
 */
export function readAntigravity(root = discoverRoot()) {
  if (root === null || !existsSync(join(root, 'brain'))) {
    return { available: false, source: SOURCE_ID, root: null, conversations: [], days: [], models: [], projects: [], totals: emptyTotals() };
  }

  const summaries = readSummaries(root);
  const projectNames = readProjectNames(root);
  const conversations = [];
  const dayMap = new Map();
  const modelMap = new Map();
  const projectMap = new Map();
  // day × model × project：给合并层拼 cells 用（每日柱状图和会话明细都靠它）
  const cellMap = new Map();
  const totals = emptyTotals();

  for (const entry of readdirSync(join(root, 'brain'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = transcriptPath(root, entry.name);
    if (!existsSync(file)) continue; // tempmediaStorage 之类不是会话

    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const summary = summaries.get(entry.name) ?? { title: '', projectId: '', workspace: '' };
    const project = summary.projectId === '' || summary.projectId === 'outside-of-project'
      ? (summary.workspace === '' ? '未归属项目' : basename(summary.workspace))
      : (projectNames.get(summary.projectId) ?? summary.projectId);

    const conv = {
      id: entry.name,
      title: summary.title,
      project,
      workspace: summary.workspace,
      steps: 0,
      billableSteps: 0,
      input: 0,
      cacheRead: 0,
      output: 0,
      models: new Set(),
      firstDay: '',
      lastDay: '',
    };

    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // 半行（正在写）直接跳过
      }
      conv.steps += 1;
      const day = String(row.created_at ?? '').slice(0, 10);
      if (day !== '') {
        if (conv.firstDay === '' || day < conv.firstDay) conv.firstDay = day;
        if (conv.lastDay === '' || day > conv.lastDay) conv.lastDay = day;
      }
      const input = num(row.input_tokens);
      const cacheRead = num(row.cache_read_tokens);
      const output = num(row.output_tokens);
      const total = input + cacheRead + output;
      if (total === 0) continue;

      conv.billableSteps += 1;
      conv.input += input;
      conv.cacheRead += cacheRead;
      conv.output += output;

      const model = typeof row.model === 'string' && row.model !== '' ? row.model : '(未标注)';
      conv.models.add(model);

      const bucket = day === '' ? '(未知)' : day;
      const d = dayMap.get(bucket) ?? { day: bucket, input: 0, cacheRead: 0, output: 0 };
      d.input += input; d.cacheRead += cacheRead; d.output += output;
      dayMap.set(bucket, d);

      const m = modelMap.get(model) ?? { model, input: 0, cacheRead: 0, output: 0, steps: 0 };
      m.input += input; m.cacheRead += cacheRead; m.output += output; m.steps += 1;
      modelMap.set(model, m);

      const cellKey = `${bucket}|${model}|${project}`;
      const cell = cellMap.get(cellKey) ?? { day: bucket, model, project, input: 0, cacheRead: 0, output: 0, steps: 0 };
      cell.input += input; cell.cacheRead += cacheRead; cell.output += output; cell.steps += 1;
      cellMap.set(cellKey, cell);

      const p = projectMap.get(project) ?? { project, input: 0, cacheRead: 0, output: 0, steps: 0, conversations: new Set() };
      p.input += input; p.cacheRead += cacheRead; p.output += output; p.steps += 1;
      p.conversations.add(entry.name);
      projectMap.set(project, p);

      totals.input += input; totals.cacheRead += cacheRead; totals.output += output;
      totals.billableSteps += 1;
    }

    totals.steps += conv.steps;
    conversations.push({
      ...conv,
      models: [...conv.models],
      total: conv.input + conv.cacheRead + conv.output,
    });
  }

  totals.total = totals.input + totals.cacheRead + totals.output;

  return {
    available: true,
    source: SOURCE_ID,
    root,
    conversations: conversations
      .filter((c) => c.total > 0)
      .sort((a, b) => b.total - a.total),
    days: [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    cells: [...cellMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    models: [...modelMap.values()].sort((a, b) => (b.input + b.cacheRead + b.output) - (a.input + a.cacheRead + a.output)),
    projects: [...projectMap.values()]
      .map((p) => ({ ...p, conversations: p.conversations.size, total: p.input + p.cacheRead + p.output }))
      .sort((a, b) => b.total - a.total),
    totals,
  };
}

function emptyTotals() {
  return { input: 0, cacheRead: 0, output: 0, total: 0, steps: 0, billableSteps: 0 };
}

let memo = null;
let memoKey = '';

/** 数据指纹：会话数与各 transcript 的最新 mtime。 */
function fingerprint(root) {
  if (root === null) return 'none';
  let count = 0;
  let latest = 0;
  try {
    for (const entry of readdirSync(join(root, 'brain'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const stat = statSync(transcriptPath(root, entry.name));
        count += 1;
        latest = Math.max(latest, stat.mtimeMs);
      } catch {
        // 不是会话目录
      }
    }
  } catch {
    return 'unreadable';
  }
  return `${root}|${count}|${Math.round(latest)}`;
}

export function readAntigravityCached(root = discoverRoot()) {
  const key = fingerprint(root);
  if (memo !== null && key === memoKey) return { ...memo, cached: true };
  const result = readAntigravity(root);
  memo = result;
  memoKey = key;
  return { ...result, cached: false };
}
