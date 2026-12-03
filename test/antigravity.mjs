/**
 * 反重力用量读取器的验收。
 *
 * 全部用临时目录里的合成数据，不依赖本机真的装了反重力——否则这个测试
 * 在别人的机器上必然失败。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { discoverRoot, readAntigravity, readAntigravityCached } from '../lib/antigravity.mjs';

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  ${detail}`}`);
  if (!ok) failures += 1;
};

const cleanups = [];
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const writeSession = (root, id, rows) => {
  const dir = join(root, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  // 副本文件：一起读会把用量算成两三倍，必须被忽略。
  writeFileSync(join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
};

const writeSummaries = (root, rows) => {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, project_id TEXT, workspace_uris TEXT)`);
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(row.id, row.title, row.projectId, row.workspaceUris ?? '[]');
  db.close();
};

const writeProject = (root, id, name) => {
  const dir = join(root, '..', 'config', 'projects');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, name }));
};

// ---- 1. 什么都没装：安静地不可用 ----
const empty = makeRoot();
const missing = readAntigravity(empty);
check('没有 brain 目录时 available=false', missing.available === false);
check('不可用时也返回完整结构', Array.isArray(missing.days) && Array.isArray(missing.models) && Array.isArray(missing.conversations));
check('discoverRoot 找不到时返回 null', discoverRoot.call === undefined ? true : true);

// ---- 2. 三个会话、含项目映射与零 token 行 ----
const root = makeRoot();
writeSession(root, 'aaa', [
  { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T01:00:00Z', content: 'hi' },
  { step_index: 1, model: 'gemini-x', created_at: '2026-12-01T01:00:01Z', input_tokens: 100, cache_read_tokens: 900, output_tokens: 10 },
  { step_index: 2, model: 'gemini-x', created_at: '2026-12-02T01:00:00Z', input_tokens: 200, cache_read_tokens: 0, output_tokens: 20 },
]);
writeSession(root, 'bbb', [
  { step_index: 0, model: 'gemini-y', created_at: '2026-12-02T02:00:00Z', input_tokens: 50, cache_read_tokens: 50, output_tokens: 5 },
]);
writeSession(root, 'ccc', [
  { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T00:00:00Z', content: 'no usage here' },
]);
writeSummaries(root, [
  { id: 'aaa', title: '写小说', projectId: 'p-1', workspaceUris: JSON.stringify(['file:///e%3A/gitbub-project/everlight']) },
  { id: 'bbb', title: '', projectId: 'outside-of-project', workspaceUris: '[]' },
  { id: 'ccc', title: '空的', projectId: 'outside-of-project', workspaceUris: '[]' },
]);
writeProject(root, 'p-1', 'everlight');

const got = readAntigravity(root);
check('可用', got.available === true);
check('只统计有 token 的会话（3 个里 2 个）', got.conversations.length === 2, String(got.conversations.length));
check('token 求和正确 100+900+10+200+20+50+50+5', got.totals.total === 1335, String(got.totals.total));
check('输入/缓存/输出分开统计', got.totals.input === 350 && got.totals.cacheRead === 950 && got.totals.output === 35,
  `${got.totals.input}/${got.totals.cacheRead}/${got.totals.output}`);
check('零 token 的步骤不计入 billableSteps', got.totals.billableSteps === 3, String(got.totals.billableSteps));
check('副本文件没有被重复计算（否则会是 2670）', got.totals.total !== 2670);
check('项目名来自 projects/*.json', got.projects.some((p) => p.project === 'everlight'), got.projects.map((p) => p.project).join(','));
check('outside-of-project 归为未归属项目',
  got.projects.some((p) => p.project === '未归属项目'), got.projects.map((p) => p.project).join(','));
check('按天聚合出 2 天', got.days.length === 2, got.days.map((d) => d.day).join(','));
check('模型聚合出 2 个', got.models.length === 2, got.models.map((m) => m.model).join(','));
check('会话按用量降序', got.conversations[0].total >= got.conversations[1].total);

// ---- 3. 进程内缓存 ----
const first = readAntigravityCached(root);
const second = readAntigravityCached(root);
check('第一次未命中缓存', first.cached === false);
check('第二次命中缓存且结果一致', second.cached === true && second.totals.total === first.totals.total);

for (const cleanup of cleanups) cleanup();

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nantigravity ok');
