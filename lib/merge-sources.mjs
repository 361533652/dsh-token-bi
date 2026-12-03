/**
 * 把反重力的用量并进账本报告。
 *
 * 目的不是「多一张卡」，而是让现有的每日柱状图、模型分布、会话明细、顶部数字
 * 直接带上这个来源——合并放在 host 层做完，前端那些组件一行都不用改。
 *
 * 两条边界必须守住：
 *   ① 金额只算 DSH。反重力按订阅 credits 计费、单价未公开，它的 cost 一律为
 *      null（前端 money() 会显示「—」），绝不参与任何金额求和。
 *   ② 没装反重力的机器上 agent.available=false，这里原样返回同一个对象，
 *      零成本、零痕迹。
 */
const SOURCE = 'antigravity';

export function mergeAgentIntoReport(report, agent, label = '反重力') {
  if (report === null || report === undefined) return report;
  if (agent === null || agent === undefined || agent.available !== true) return report;

  const cells = Array.isArray(agent.cells) ? agent.cells : [];
  const conversations = Array.isArray(agent.conversations) ? agent.conversations : [];
  if (cells.length === 0 && conversations.length === 0) return report;

  const merged = { ...report };

  // ---- cells：每日柱状图的堆叠单元 ----
  merged.cells = [
    ...(report.cells ?? []),
    ...cells.map((cell) => ({
      day: cell.day,
      provider: SOURCE,
      model: cell.model,
      cwd: cell.project,
      input: cell.input,
      output: cell.output,
      cacheRead: cell.cacheRead,
      cacheWrite: 0,
      total: cell.input + cell.cacheRead + cell.output,
      calls: 0,
      cost: null,        // 没有单价，不给数
      priced: false,
      source: SOURCE,
    })),
  ];

  // ---- days ----
  const dayMap = new Map((report.days ?? []).map((row) => [row.day, { ...row }]));
  for (const cell of cells) {
    const total = cell.input + cell.cacheRead + cell.output;
    const row = dayMap.get(cell.day) ?? {
      day: cell.day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      total: 0, calls: 0, sessions: 0, cost: 0, unpricedTokens: 0,
    };
    row.input += cell.input;
    row.output += cell.output;
    row.cacheRead += cell.cacheRead;
    row.total += total;
    row.unpricedTokens += total;
    dayMap.set(cell.day, row);
  }
  merged.days = [...dayMap.values()].sort((a, b) => String(a.day).localeCompare(String(b.day)));

  // ---- models ----
  const sessionCount = new Map();
  for (const conv of conversations) {
    for (const model of conv.models ?? []) {
      sessionCount.set(model, (sessionCount.get(model) ?? 0) + 1);
    }
  }
  merged.models = [
    ...(report.models ?? []),
    ...(agent.models ?? []).map((m) => ({
      provider: SOURCE,
      model: m.model,
      input: m.input,
      output: m.output,
      cacheRead: m.cacheRead,
      cacheWrite: 0,
      total: m.input + m.cacheRead + m.output,
      sessions: sessionCount.get(m.model) ?? 0,
      cost: null,
      unpricedTokens: m.input + m.cacheRead + m.output,
      priced: false,
      source: SOURCE,
    })),
  ].sort((a, b) => (b.total ?? 0) - (a.total ?? 0));

  // ---- 工作区（用项目名当 cwd，和 DSH 的路径并列） ----
  merged.cwds = [
    ...(report.cwds ?? []),
    ...(agent.projects ?? []).map((p) => ({
      cwd: p.project,
      input: p.input,
      output: p.output,
      cacheRead: p.cacheRead,
      cacheWrite: 0,
      total: p.input + p.cacheRead + p.output,
      sessions: p.conversations,
      cost: null,
      unpricedTokens: p.input + p.cacheRead + p.output,
      priced: false,
      source: SOURCE,
    })),
  ].sort((a, b) => (b.total ?? 0) - (a.total ?? 0));

  // ---- sessions：会话明细直接多出这些行 ----
  merged.sessions = [
    ...(report.sessions ?? []),
    ...conversations.map((conv) => {
      const dayTotals = {};
      const dayModels = {};
      for (const cell of cells) {
        if (cell.project !== conv.project) continue;
        if (!(conv.models ?? []).includes(cell.model)) continue;
        const total = cell.input + cell.cacheRead + cell.output;
        dayTotals[cell.day] = dayTotals[cell.day] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: null };
        dayTotals[cell.day].input += cell.input;
        dayTotals[cell.day].output += cell.output;
        dayTotals[cell.day].cacheRead += cell.cacheRead;
        dayTotals[cell.day].total += total;
        dayModels[cell.day] = dayModels[cell.day] ?? [];
        const existing = dayModels[cell.day].find((entry) => entry.model === cell.model);
        if (existing === undefined) {
          dayModels[cell.day].push({ provider: SOURCE, model: cell.model, total, cost: null });
        } else {
          existing.total += total;
        }
      }
      return {
        id: `antigravity:${conv.id}`,
        title: conv.title === '' ? conv.id.slice(0, 8) : conv.title,
        cwd: conv.project,
        parentSession: null,
        delegationDepth: 0,
        live: false,
        firstTime: conv.firstDay === '' ? 0 : Date.parse(`${conv.firstDay}T00:00:00Z`),
        lastTime: conv.lastDay === '' ? 0 : Date.parse(`${conv.lastDay}T23:59:59Z`),
        totals: {
          input: conv.input, output: conv.output, cacheRead: conv.cacheRead, cacheWrite: 0,
          total: conv.total, cost: null, unpricedTokens: conv.total,
        },
        turns: 0,
        models: (conv.models ?? []).map((model) => ({ provider: SOURCE, model })),
        days: Object.keys(dayTotals).sort(),
        dayTotals,
        dayModels,
        turnDays: [],
        source: SOURCE,
      };
    }),
  ];

  // ---- totals：token 相加，金额原样（只代表 DSH） ----
  const t = report.totals ?? {};
  merged.totals = {
    ...t,
    input: (t.input ?? 0) + agent.totals.input,
    output: (t.output ?? 0) + agent.totals.output,
    cacheRead: (t.cacheRead ?? 0) + agent.totals.cacheRead,
    total: (t.total ?? 0) + agent.totals.total,
    unpricedTokens: (t.unpricedTokens ?? 0) + agent.totals.total,
    sessions: (t.sessions ?? 0) + conversations.length,
  };

  merged.sources = [
    { id: 'dsh', label: 'DSH', hasCost: true },
    { id: SOURCE, label, hasCost: false },
  ];

  return merged;
}
