/**
 * Commit volume from the local git repositories the agent has worked in.
 *
 * Two numbers per day, and they answer different questions:
 *   - every commit authored by the user, with the lines it added and removed
 *     (`git log --numstat`);
 *   - the subset the agent itself drove, found by matching commit subjects
 *     against the `git commit -m "..."` commands in the session logs.
 *
 * Reading the logs is the awkward part. `session.v4.jsonl.zstd` is a stack of
 * zstd frames and a plain decompress returns only the first one, so the file
 * looks almost empty; every frame has to be split out and decoded on its own.
 * That is expensive over a few hundred megabytes, so the extraction is cached
 * per log against its size and mtime — only a log that actually changed is read
 * again, and the whole store is warmed once at startup instead of in a request.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';

const LOG_NAME = /^session\.v\d+\.jsonl\.zstd$/;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Emails that count as "the user" when reading a repository's history.
 *
 * Read from the machine's own git config (global + per-repo overrides), never
 * hardcoded: on someone else's computer the author emails are theirs, and a
 * fixed list would silently report zero commits for everyone but the original
 * author. DSH_TOKEN_BI_MINE can add extra identities (comma separated).
 */
function mineEmails() {
  const set = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim() !== '') set.add(value.trim().toLowerCase());
  };
  try {
    add(execFileSync('git', ['config', '--get', 'user.email'], { encoding: 'utf8' }).trim());
  } catch {
    // No global identity configured; per-repo configs below may still have one.
  }
  for (const extra of String(process.env.DSH_TOKEN_BI_MINE ?? '').split(',')) add(extra);
  return set;
}

const SEP = '\u0000';

/**
 * Decode every zstd frame in a buffer and concatenate the text.
 *
 * The magic bytes can also occur inside a compressed payload, so splitting on
 * every occurrence and decoding blindly cuts a real frame in half — and both
 * halves then fail, silently dropping a whole frame's worth of events. The frame
 * is therefore grown greedily: take the next candidate boundary and only accept
 * the slice once it decompresses to a JSON object, otherwise swallow the next
 * candidate and try again.
 */
export function decodeFrames(buffer) {
  const starts = [];
  let at = buffer.indexOf(ZSTD_MAGIC, 0);
  while (at >= 0) {
    starts.push(at);
    at = buffer.indexOf(ZSTD_MAGIC, at + 4);
  }
  if (starts.length === 0) return '';

  const parts = [];
  let index = 0;
  while (index < starts.length) {
    let next = -1;
    for (let candidate = index + 1; candidate <= starts.length; candidate += 1) {
      const end = candidate < starts.length ? starts[candidate] : buffer.length;
      try {
        const text = zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8');
        if (text.startsWith('{')) {
          parts.push(text);
          next = candidate;
          break;
        }
      } catch {
        // Not a frame boundary; widen the slice and retry.
      }
    }
    // An unreadable candidate is a stray magic inside a payload; skip it.
    index = next < 0 ? index + 1 : next;
  }
  return parts.join('');
}

const tidy = (text) => text
  .replace(/\\+n/g, ' ')
  .replace(/\\+$/, '')
  .replace(/\s+/g, ' ')
  .trim();

const tidyPath = (path) => path
  .replace(/\\\\/g, '\\')
  .replace(/\//g, '\\')
  .replace(/\\+$/, '')
  .toLowerCase();

/** `cd \"E:/x\"` and `git -C E:\\x` both appear, escaped by the JSON payload. */
const REPO_NEAR = /(?:cd\s+|(?:git\s+)?-C\s+)\\?"?([A-Za-z]:[^\s"']+)/g;
const COMMIT_SUBJECT = /git commit[^"']*?-m\s+\\?["']([^"']{4,200})/g;

/** When this session began, from its header. `null` when it cannot be read. */
function sessionStartedAt(text) {
  const head = text.slice(0, 4096);
  if (!head.includes('"createdAt"')) return null;
  try {
    const header = JSON.parse(head.split('\n')[0]);
    const stamp = header.createdAt ?? header.time;
    if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp;
    if (typeof stamp === 'string') {
      const parsed = Date.parse(stamp);
      return Number.isFinite(parsed) ? parsed : null;
    }
  } catch {
    // Not a readable header.
  }
  return null;
}

/** Pairs typed into one session log, as `repo\0subject` strings. */
function subjectsFromLog(text) {
  const pairs = [];
  if (!text.includes('git commit')) return pairs;

  let sessionCwd = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"cwd"')) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event.cwd === 'string') {
        sessionCwd = tidyPath(event.cwd);
        break;
      }
    } catch {
      // Not the header; keep looking.
    }
  }

  COMMIT_SUBJECT.lastIndex = 0;
  let match;
  while ((match = COMMIT_SUBJECT.exec(text)) !== null) {
    const subject = tidy(match[1]);
    const before = text.slice(Math.max(0, match.index - 800), match.index);
    const near = [...before.matchAll(REPO_NEAR)];
    const repo = near.length > 0 ? tidyPath(near[near.length - 1][1]) : sessionCwd;
    if (repo === null) continue;
    pairs.push(`${repo}${SEP}${subject}`);
  }
  return pairs;
}

/** Every (repo, subject) the agent typed as a commit, across all sessions. */
export function readAgentCommits(root) {
  const found = new Set();
  if (root === undefined || !existsSync(root)) return { pairs: found, earliest: null };

  const cacheFile = join(root, '.token-bi-cache', 'commits-logs.json');
  let previous = {};
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed !== null && typeof parsed.logs === 'object') previous = parsed.logs;
    } catch {
      previous = {};
    }
  }

  const next = {};
  let decoded = 0;
  let reused = 0;

  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const sub = join(root, dir.name);
    let sessions;
    try {
      sessions = readdirSync(sub, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      let files;
      try {
        files = readdirSync(join(sub, session.name));
      } catch {
        continue;
      }
      for (const name of files) {
        if (!LOG_NAME.test(name)) continue;
        const file = join(sub, session.name, name);
        let stat;
        try {
          stat = statSync(file);
        } catch {
          continue;
        }
        const key = file.toLowerCase();
        const hit = previous[key];
        if (hit !== undefined && hit.size === stat.size && hit.mtime === Math.round(stat.mtimeMs)) {
          next[key] = hit;
          for (const pair of hit.pairs) found.add(pair);
          reused += 1;
          continue;
        }
        let buffer;
        try {
          buffer = readFileSync(file);
        } catch {
          continue;
        }
        const text = decodeFrames(buffer);
        const pairs = subjectsFromLog(text);
        next[key] = { size: stat.size, mtime: Math.round(stat.mtimeMs), pairs, started: sessionStartedAt(text) };
        for (const pair of pairs) found.add(pair);
        decoded += 1;
      }
    }
  }

  if (decoded > 0) {
    try {
      mkdirSync(join(root, '.token-bi-cache'), { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ logs: next }));
    } catch {
      // A read-only store still answers from memory.
    }
  }
  // The oldest session on disk bounds what can be attributed at all: a commit
  // made before the first retained session has no log to match against, so
  // counting it as "not the agent's" would be a statement about the log
  // retention, not about the work.
  let earliest = null;
  for (const entry of Object.values(next)) {
    if (typeof entry.started !== 'number') continue;
    if (earliest === null || entry.started < earliest) earliest = entry.started;
  }
  if (process.env.DSH_TOKEN_BI_DEBUG === '1') {
    console.log(`[commits] decoded ${decoded} log(s), reused ${reused}, earliest session ${earliest === null ? 'unknown' : new Date(earliest).toISOString().slice(0, 10)}`);
  }
  return { pairs: found, earliest };
}

/** Lines added/removed and commit counts per day, split by who drove them. */
export function buildCommitSeries(root) {
  const { pairs: agent, earliest } = readAgentCommits(root);
  const mine = mineEmails();
  // Per-repo overrides: a repo may commit under a different identity than the
  // global one (e.g. a work email). Read each repo's own config so those commits
  // are not silently dropped on this machine or any other.
  const reposToScan = [...new Set([...agent].map((key) => key.split(SEP)[0]))]
    .filter((repo) => existsSync(join(repo, '.git')));
  for (const repo of reposToScan) {
    try {
      const email = execFileSync('git', ['-C', repo, 'config', '--get', 'user.email'], { encoding: 'utf8' }).trim();
      if (email !== '') mine.add(email.toLowerCase());
    } catch {
      // Repo has no local override; the global identity already covers it.
    }
  }
  // Commits older than the first retained session cannot be matched to anything,
  // so they are left out of the series rather than counted as unattributed. That
  // keeps the ratio about the work instead of about log retention.
  const sinceDay = earliest === null ? undefined : new Date(earliest).toISOString().slice(0, 10);
  const mentioned = [...new Set([...agent].map((key) => key.split(SEP)[0]))];
  const repos = mentioned.filter((repo) => existsSync(join(repo, '.git')));
  const missingRepos = mentioned.filter((repo) => !existsSync(join(repo, '.git')));
  // Pairs whose repository is gone cannot be attributed; saying how many keeps
  // the headline share honest instead of quietly losing them.
  let unattributed = 0;
  for (const key of agent) {
    if (missingRepos.includes(key.split(SEP)[0])) unattributed += 1;
  }

  const days = new Map();
  const totals = { aiCommits: 0, humanCommits: 0, aiAdded: 0, humanAdded: 0, aiRemoved: 0, humanRemoved: 0 };
  const byRepo = [];

  for (const repo of repos) {
    const wanted = new Set();
    const prefixes = new Set();
    for (const key of agent) {
      const [at, subject] = key.split(SEP);
      if (at !== repo) continue;
      wanted.add(subject);
      prefixes.add(subject.slice(0, 40));
    }

    let log;
    try {
      log = execFileSync('git', ['-C', repo, 'log', '--numstat', '--pretty=format:@@%ad%x09%ae%x09%s', '--date=short'], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
      }).trim();
    } catch {
      continue;
    }
    if (log === '') continue;

    let current = null;
    let repoAi = 0;
    let repoHuman = 0;
    for (const line of log.split('\n')) {
      if (line.startsWith('@@')) {
        const [day, email, subject] = line.slice(2).split('\t');
        const isMine = mine.has((email ?? '').trim().toLowerCase());
        const clean = tidy(subject ?? '');
        const isAgent = wanted.has(clean) || prefixes.has(clean.slice(0, 40));
        current = isMine && (sinceDay === undefined || day >= sinceDay) ? { day, isAgent } : null;
        if (current === null) continue;
        if (!days.has(day)) days.set(day, { day, aiCommits: 0, humanCommits: 0, aiAdded: 0, humanAdded: 0, aiRemoved: 0, humanRemoved: 0 });
        if (isAgent) {
          totals.aiCommits += 1;
          repoAi += 1;
          days.get(day).aiCommits += 1;
        } else {
          totals.humanCommits += 1;
          repoHuman += 1;
          days.get(day).humanCommits += 1;
        }
        continue;
      }
      if (current === null || line.trim() === '') continue;
      const [added, removed] = line.split('\t');
      if (added === '-' || removed === '-') continue;
      const add = Number(added) || 0;
      const del = Number(removed) || 0;
      const slot = days.get(current.day);
      if (current.isAgent) {
        totals.aiAdded += add;
        totals.aiRemoved += del;
        slot.aiAdded += add;
        slot.aiRemoved += del;
      } else {
        totals.humanAdded += add;
        totals.humanRemoved += del;
        slot.humanAdded += add;
        slot.humanRemoved += del;
      }
    }
    byRepo.push({ repo: repo.replace(/^[a-z]:\\/, ''), aiCommits: repoAi, humanCommits: repoHuman });
  }

  return {
    generatedAt: Date.now(),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    totals: { ...totals, unattributed },
    // Everything is measured from here: commits older than the first retained
    // session are outside what attribution can say anything about.
    sinceDay,
    // Repositories the logs mention but which no longer exist on disk. Their
    // commits are simply not visible; the reader deserves to know the count.
    missingRepos: missingRepos.slice(0, 20),
    repos: byRepo.sort((a, b) => (b.aiCommits + b.humanCommits) - (a.aiCommits + a.humanCommits)),
  };
}

/**
 * The series, memoised in this process.
 *
 * A rebuild costs about a minute when every log has to be decoded, so the answer
 * is kept in memory and only rebuilt when asked to explicitly. Startup warms it
 * in the background, which is why opening the panel never waits for it.
 */
let memo = null;
let memoAt = 0;

export function readCommitSeries(root, { refresh = false } = {}) {
  const warm = memo !== null && Date.now() - memoAt < 10 * 60 * 1000;
  if (warm && !refresh) return { ...memo, cached: true };
  if (memo !== null && !refresh) return { ...memo, cached: true, stale: true };

  const series = buildCommitSeries(root);
  memo = series;
  memoAt = Date.now();
  try {
    mkdirSync(join(root, '.token-bi-cache'), { recursive: true });
    writeFileSync(join(root, '.token-bi-cache', 'commits.json'), JSON.stringify(series));
  } catch {
    // A read-only store still answers for this process.
  }
  return { ...series, cached: false };
}

/** Seed the in-memory copy from disk so the first request is instant. */
export function loadCommitCache(root) {
  if (root === undefined) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(root, '.token-bi-cache', 'commits.json'), 'utf8'));
    if (parsed !== null && Array.isArray(parsed.days)) {
      memo = parsed;
      memoAt = 0; // treat as stale so a rebuild can still happen
      return parsed;
    }
  } catch {
    // No usable cache yet.
  }
  return null;
}