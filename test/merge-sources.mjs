/**
 * 合并层的验收：把反重力并进账本报告。
 *
 * 重点是两条边界——金额只算 DSH、没装反重力时原样返回。
 */
import { mergeAgentIntoReport } from '../lib/merge-sources.mjs';

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  ${detail}`}`);
  if (!ok) failures += 1;
};

const report = {
  generatedAt: 1,
  totals: { input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, total: 10100, cost: 12.5, unpricedTokens: 0, sessions: 2, turns: 5 },
  days: [{ day: '2026-12-01', input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, total: 10100, calls: 0, sessions: 2, cost: 12.5, unpricedTokens: 0 }],
  models: [{ provider: 'codearts', model: 'deepseek-v4.1-flash-1017', input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, total: 10100, sessions: 2, cost: 12.5, unpricedTokens: 0 }],
  cwds: [{ cwd: 'E:\\dsh\\workspace', input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, total: 10100, sessions: 2, cost: 12.5, unpricedTokens: 0 }],
  sessions: [{ id: 'session-a', title: 'DSH 会话', cwd: 'E:\\dsh\\workspace', totals: { input: 1000, output: 100, cacheRead: 9000, total: 10100, cost: 12.5 }, days: ['2026-12-01'], dayTotals: {}, dayModels: {}, models: [{ provider: 'codearts', model: 'deepseek-v4.1-flash-1017' }] }],
  cells: [{ day: '2026-12-01', provider: 'codearts', model: 'deepseek-v4.1-flash-1017', cwd: 'E:\\dsh\\workspace', input: 1000, output: 100, cacheRead: 9000, cacheWrite: 0, total: 10100, calls: 0, cost: 12.5, priced: true }],
};

const agent = {
  available: true,
  totals: { input: 50, cacheRead: 950, output: 5, total: 1005, steps: 3, billableSteps: 2 },
  cells: [{ day: '2026-12-02', model: 'gemini-x', project: 'everlight', input: 50, cacheRead: 950, output: 5, steps: 2 }],
  models: [{ model: 'gemini-x', input: 50, cacheRead: 950, output: 5, steps: 2 }],
  projects: [{ project: 'everlight', input: 50, cacheRead: 950, output: 5, steps: 2, conversations: 1, total: 1005 }],
  conversations: [{
    id: 'cascade-1', title: '查看项目文件', project: 'everlight', workspace: 'E:\\gitbub-project\\everlight',
    steps: 3, billableSteps: 2, input: 50, cacheRead: 950, output: 5, total: 1005,
    models: ['gemini-x'], firstDay: '2026-12-02', lastDay: '2026-12-02',
  }],
};

// ---- 1. 没装反重力：原样返回 ----
const untouched = mergeAgentIntoReport(report, { available: false });
check('不可用时返回同一个对象（零痕迹）', untouched === report);
check('不可用时不产生 sources 字段', untouched.sources === undefined);

// ---- 2. 合并 ----
const merged = mergeAgentIntoReport(report, agent, '反重力');
check('token 总量相加', merged.totals.total === 11105, String(merged.totals.total));
check('输入/缓存/输出分别相加', merged.totals.input === 1050 && merged.totals.cacheRead === 9950 && merged.totals.output === 105,
  `${merged.totals.input}/${merged.totals.cacheRead}/${merged.totals.output}`);
check('金额保持 DSH 原值（不含反重力）', merged.totals.cost === 12.5, String(merged.totals.cost));
check('会话数相加', merged.totals.sessions === 3, String(merged.totals.sessions));

check('cells 多出一条反重力', merged.cells.length === 2 && merged.cells[1].provider === 'antigravity');
check('反重力 cell 的 cost 是 null', merged.cells[1].cost === null);
check('反重力 cell 标记 priced=false', merged.cells[1].priced === false);

check('days 合并出两天', merged.days.length === 2 && merged.days[1].day === '2026-12-02', merged.days.map((d) => d.day).join(','));
check('days 里反重力那天的 total 正确', merged.days[1].total === 1005, String(merged.days[1].total));
check('days 的金额没被反重力污染', merged.days[0].cost === 12.5, String(merged.days[0].cost));

check('models 出现 antigravity/gemini-x', merged.models.some((m) => m.provider === 'antigravity' && m.model === 'gemini-x'));
check('反重力模型 cost 为 null', merged.models.find((m) => m.provider === 'antigravity').cost === null);

check('cwds 出现项目名', merged.cwds.some((c) => c.cwd === 'everlight'), merged.cwds.map((c) => c.cwd).join(','));

const added = merged.sessions.find((row) => row.id === 'antigravity:cascade-1');
check('会话明细多出反重力会话', added !== undefined);
check('会话 id 带来源前缀避免撞车', String(added?.id).startsWith('antigravity:'));
check('会话 title 正确', added?.title === '查看项目文件', added?.title);
check('会话 cwd 是项目名', added?.cwd === 'everlight', added?.cwd);
check('会话 days 非空（明细按它过滤）', Array.isArray(added?.days) && added.days.length === 1, JSON.stringify(added?.days));
check('会话 dayModels 有当天数据', added?.dayModels?.['2026-12-02']?.length === 1);
check('会话 cost 为 null', added?.totals?.cost === null);
check('原 DSH 会话未被改动', merged.sessions[0].id === 'session-a');

check('sources 标出两个来源及是否有金额', merged.sources.length === 2 && merged.sources[0].hasCost === true && merged.sources[1].hasCost === false);

// ---- 3. 空数据不产生噪音 ----
const empty = mergeAgentIntoReport(report, { available: true, cells: [], conversations: [], models: [], projects: [], totals: { input: 0, cacheRead: 0, output: 0, total: 0 } });
check('可用但没有数据时原样返回', empty.cells.length === report.cells.length);

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nmerge sources ok');
