// Parallel cross-review: a second, independent model checks Codex's work.
//
// Design rules (user-approved):
// - The user's original words go to both models unchanged. No AI relays or
//   rewrites the request between them.
// - The reviewer must never trust Codex's own summary. It writes its own
//   understanding BEFORE the work starts, then verifies with evidence AFTER.
// - Only machine-checkable, falsifiable claims count (file paths, line numbers,
//   test results, hashes). "Looks fine" / "tests passed" without evidence is
//   explicitly forbidden.
// - This module never writes to the project. It only reads a bounded git diff.
// - No key, token, config or account data is ever sent to the API.

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const DEFAULT_MODEL = 'deepseek-chat';
export const DEFAULT_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const MAX_DIFF_CHARS = 12000;
const MAX_PROMPT_CHARS = 24000;
const REVIEW_SYSTEM = '你是独立的核对员。你只客观记录看到的事实，以及哪些要求没有找到对应证据；不下"谁做错了"的结论，不给改法。执行的人会自己核对判断。用中文回答。';

let cachedRegistryKey;
// The service is launched by Task Scheduler, whose environment snapshot may
// predate a newly added user-level variable. Fall back to the registry once.
export function readDeepSeekKey(env = process.env) {
  const fromEnv = String(env.DEEPSEEK_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  if (cachedRegistryKey !== undefined) return cachedRegistryKey;
  if (process.platform !== 'win32') return (cachedRegistryKey = '');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "[Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY','User')"],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    cachedRegistryKey = String(out || '').trim();
  } catch { cachedRegistryKey = ''; }
  return cachedRegistryKey;
}

export const BRIEF_FILENAME = 'PROJECT_BRIEF.md';
const MAX_BRIEF_CHARS = 4000;

// A fixed, human-readable project brief. It is context, never a verdict:
// the reviewer may use it to understand "why this way", but must still judge
// only from evidence. It is read fresh every call; no conversation history is
// ever kept between tasks.
export async function readProjectBrief(cwd, fsImpl = fs) {
  if (!cwd) return '';
  try {
    const text = await fsImpl.readFile(path.join(cwd, BRIEF_FILENAME), 'utf8');
    return String(text || '').slice(0, MAX_BRIEF_CHARS);
  } catch { return ''; }
}

export function buildIntentPrompt({ prompt = '', cwd = '', brief = '' } = {}) {
  return [
    '你是独立验收员。开发者即将开始工作。你还没有看到任何结果，只拿到用户的原话。',
    '只根据下面的原话，写出三件事：',
    '1. 你认为用户真正想要什么（一句话）。',
    '2. 你认为验收标准是什么（必须机器可判、能证伪，例如文件路径、测试结果、哈希、截图）。',
    '3. 原话里含糊、需要澄清的地方（没有就写「无」）。',
    '不要写代码，不要猜实现，不要修改任何文件。中文，300 字以内。',
    '',
    '【用户原话】',
    String(prompt).slice(0, 4000),
    '【工作目录】',
    String(cwd).slice(0, 300),
    '【项目简报·仅作背景，不是结论】',
    String(brief || '（无简报）').slice(0, MAX_BRIEF_CHARS),
  ].join('\n');
}

export function buildReviewPrompt({ prompt = '', intent = '', cwd = '', brief = '', diffStat = '', diff = '', commits = '', newFiles = '', testHints = '', finalText = '' } = {}) {
  return [
    '你是独立核对员。你的输出是给执行的人看的客观参考，不是命令，也不是裁决。执行的人会自己核对、自己判断、自己决定怎么做。',
    '不许采信「开发者自述」当作证据，它只是一条线索。',
    '',
    '按顺序做三件客观的事：',
    '1. 从【用户原话】和【开工前独立理解】列出这次要看的几个点。',
    '2. 对着【实际改动】【最近已提交记录】【新增文件】【测试输出】，逐条写你实际看到什么：文件路径、行号、测试结论、提交哈希或日期。看不到就写「未找到对应证据」，不要猜、不要推断是谁的错。',
    '【最近已提交记录】只是一条线索，不是本轮成果的证明：它带日期，但可能包含这次任务之前就存在的旧提交。只能客观写「看到某日期某哈希提过某文件」，不许把它算作「本轮完成」，也不许因此说「没做」——是否属于本轮由执行的人自己判断。',
    '3. 如果改动发生在多个目录，只客观写清「在哪个目录看到什么、文件日期是什么」，不要说「改错地方」这类定性判断——目录是否合适由执行的人自己判断。',
    '',
    '不要给改法、不要给替代方案、不要下「通过/不通过」这类裁决结论。',
    '用一句话总结证据情况即可，例如「X 项有证据，Y 项未找到对应证据」。',
    '然后另起一行输出【事实更新】，只写这次改动里能证实的新事实（新增模块、采用的方案、后续计划），每条一句话；没有就写「无」。不许写你的评价或建议。',
    '禁止输出「看起来不错」「测试通过」这类没有证据的空话，也禁止「应该改成……」「改错了」这类指令或定性。中文，700 字以内。',
    '',
    '【用户原话】', String(prompt).slice(0, 4000),
    '【开工前独立理解】', String(intent || '（未取得，请仅根据用户原话判断）').slice(0, 2000),
    '【工作目录】', String(cwd).slice(0, 300),
    '【项目简报·仅作背景，不是结论】', String(brief || '（无简报）').slice(0, MAX_BRIEF_CHARS),
    '【实际改动·统计】', String(diffStat || '（无 git 改动记录）').slice(0, 2000),
    '【实际改动·明细】', String(diff || '（无未提交改动；工作可能已提交，见下一栏）').slice(0, MAX_DIFF_CHARS),
    '【最近已提交记录·哈希+日期+文件，仅作线索，不等于本轮成果】', String(commits || '（无已提交记录）').slice(0, 6000),
    '【新增文件·git 未跟踪，git diff 看不到】', String(newFiles || '（无新增文件）').slice(0, MAX_DIFF_CHARS),
    '【测试输出摘要】', String(testHints || '（未提供测试输出）').slice(0, 3000),
    '【开发者自述完成内容·仅供参考】', String(finalText).slice(0, 4000),
  ].join('\n').slice(0, MAX_PROMPT_CHARS);
}

function trimDiff(text, limit = MAX_DIFF_CHARS) {
  const value = String(text || '');
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…（改动过长，已截断）`;
}

// Collect bounded evidence. execFile is injected so tests never touch a repo.
export const MAX_COMMITS = 6;

export async function collectEvidence({ cwd = '', finalText = '', execFile = null } = {}) {
  let diffStat = '';
  let diff = '';
  let commits = '';
  if (cwd && typeof execFile === 'function') {
    const run = args => new Promise((resolve, reject) => {
      execFile('git', ['-C', cwd, ...args], { timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
        (error, stdout) => error ? reject(error) : resolve(String(stdout || '')));
    });
    try { diffStat = trimDiff(await run(['diff', '--stat']), 2000); } catch { diffStat = ''; }
    try { diff = trimDiff(await run(['diff', '--unified=1']), MAX_DIFF_CHARS); } catch { diff = ''; }
    // Many projects commit each step, leaving a clean tree: `git diff` then
    // reports nothing even though real work landed. Read the most recent
    // commits (hash + date + touched files) as LEADS only - never as proof
    // they belong to this turn. Dates are included so the reviewer can tell.
    try {
      commits = trimDiff(await run([
        'log', `-${MAX_COMMITS}`, '--date=short',
        '--pretty=format:%h %ad %s', '--name-only',
      ]), 6000);
    } catch { commits = ''; }
  }
  const testHints = String(finalText || '')
    .split('\n')
    .filter(line => /test|测试|pass|fail|error|通过|失败|npm|flutter|build|构建|exit|哈希|sha256/i.test(line))
    .slice(0, 30)
    .join('\n');
  return { diffStat, diff, commits, testHints };
}

// Untracked files never appear in `git diff`. Collect their text so a brand-new
// module is actually reviewed. Sensitive paths are skipped on purpose.
const NEW_FILE_EXTS = /\.(mjs|cjs|js|jsx|ts|tsx|py|dart|rs|go|java|kt|html?|css|scss|md|txt|json|ya?ml|toml|sql|ps1|bat|sh)$/i;
const SENSITIVE_PATH = /(^|[\/\\])(\.env|.*(secret|credential|token|password|private|vault|account|\.key|\.pem)).*$/i;
const MAX_NEW_FILES = 12;
const MAX_NEW_FILE_CHARS = 1800;
const MAX_NEW_FILES_TOTAL = 12000;

export async function collectNewFiles({ cwd = '', execFile = null, fsImpl = fs } = {}) {
  if (!cwd || typeof execFile !== 'function') return '';
  const list = await new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'ls-files', '--others', '--exclude-standard'],
      { timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? '' : String(stdout || '')));
  });
  const paths = list.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .filter(p => !SENSITIVE_PATH.test(p) && NEW_FILE_EXTS.test(p))
    .filter(p => path.basename(p) !== BRIEF_FILENAME)
    .slice(0, MAX_NEW_FILES);
  const blocks = [];
  let total = 0;
  for (const rel of paths) {
    if (total >= MAX_NEW_FILES_TOTAL) break;
    try {
      const text = String(await fsImpl.readFile(path.join(cwd, rel), 'utf8') || '').slice(0, MAX_NEW_FILE_CHARS);
      if (!text.trim()) continue;
      const block = `--- ${rel} ---\n${text}`;
      blocks.push(block);
      total += block.length;
    } catch { /* unreadable file: skip, never fail the review */ }
  }
  return blocks.join('\n');
}

// Extract the fact-only note DeepSeek appends after its verdict. Never let the
// model overwrite human-written brief content: it is appended as one dated line.
export function extractBriefFact(review = '') {
  const text = String(review || '');
  const match = text.match(/【事实更新】([\s\S]*?)(?:【\/事实更新】|$)/);
  if (!match) return '';
  const fact = match[1].split('\n').map(s => s.trim()).filter(Boolean)
    .filter(s => !/^无[。.]?$/.test(s))
    .join(' ').slice(0, 600);
  return fact;
}

export async function appendBriefFact({ cwd = '', fact = '', fsImpl = fs, now = new Date() } = {}) {
  if (!cwd || !fact) return false;
  const stamp = now.toISOString().slice(0, 10);
  const line = `\n- ${stamp} ${fact}\n`;
  const file = path.join(cwd, BRIEF_FILENAME);
  try {
    let current = '';
    try { current = String(await fsImpl.readFile(file, 'utf8') || ''); } catch { /* first brief */ }
    if (!current.includes('## 验收记录的事实')) current += '\n## 验收记录的事实\n';
    await fsImpl.writeFile(file, current.trimEnd() + line, 'utf8');
    return true;
  } catch { return false; }
}

export async function callDeepSeek({ key, prompt, model = DEFAULT_MODEL, endpoint = DEFAULT_ENDPOINT, fetchImpl = globalThis.fetch, timeoutMs = 60000 } = {}) {
  if (!key) throw Error('缺少 DeepSeek API key');
  if (!prompt) throw Error('缺少验收提示词');
  if (typeof fetchImpl !== 'function') throw Error('当前环境不支持 fetch');
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: REVIEW_SYSTEM }, { role: 'user', content: prompt }], stream: false, temperature: 0.2 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) {
    const detail = typeof response?.text === 'function' ? (await response.text()).slice(0, 300) : '';
    throw Error(`DeepSeek 请求失败（${response?.status || 'unknown'}）${detail ? `：${detail}` : ''}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw Error('DeepSeek 没有返回内容');
  return String(content);
}

export function formatReport({ intent = '', review = '', taskId = '', status = 'completed', cwd = '' } = {}) {
  const head = `【交叉验收·${status === 'completed' ? '完成' : '中断'}】${taskId ? `\n任务：${taskId}` : ''}${cwd ? `\n目录：${cwd}` : ''}`;
  return [head, '', '一、开工前独立理解（未看开发者结论）', intent || '（未取得）', '', '二、完工后证据验收', review || '（未取得）'].join('\n');
}

// The reviewer no longer issues a verdict. This only classifies how much
// evidence was actually found, so the user-facing line stays factual.
export function reviewVerdict(text = '') {
  const value = String(text);
  if (value && !/通过|未找到对应证据|无法验证|有证据/.test(value)) return 'unknown';
  const gaps = unverifiableCount(value);
  if (gaps >= 3) return 'fail';
  if (gaps >= 1) return 'conditional';
  return 'pass';
}

// How many claims the reviewer could not check. A high count means no
// evidence was available (often: no git repo / old thread / files outside the
// diff) — NOT that the developer did nothing. It is an observation, not a
// verdict, and never drives any action.
export function unverifiableCount(review = '') {
  const text = String(review || '');
  const repeated = (text.match(/无法验证|未找到对应证据/g) || []).length;
  // Also recognise a summary like "六条中五条无法验证" / "5 条无法验证".
  const cn = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  let summary = 0;
  for (const match of text.matchAll(/(?:^|[^\d])([0-9一二两三四五六七八九十]+)\s*条(?:无法验证|未找到对应证据)/gm)) {
    const raw = match[1];
    const value = /^\d+$/.test(raw) ? Number(raw) : (cn[raw] || 0);
    summary = Math.max(summary, value);
  }
  return Math.max(repeated, summary);
}

// Short, plain-language line for a non-programmer. Full report stays on disk
// as a reference for whoever executes the work; this is the only thing pushed
// to the user's chat. Purely descriptive - never a verdict and never an order.
export function humanSummary({ verdict = 'unknown', review = '' } = {}) {
  const unverified = unverifiableCount(review);
  if (verdict === 'pass') return '证据都找到了，记录已存档，供执行的人参考，你不用管。';
  if (verdict === 'conditional') return '部分条目没找到对应证据，只是客观记录，供执行的人自己核对，你不用管。';
  if (verdict === 'fail') {
    if (unverified >= 3) return '这次没找到可核对的记录，不算它没做。记录已存档，你不用管。';
    return '有几处没找到对应证据，只是客观记录，供执行的人自己核对，你不用管。';
  }
  return '这次记录不确定，已存档，供执行的人参考，你不用管。';
}

// Cross-review is a reference only. It never sends findings back to Codex as
// an order to rework: the executor verifies and decides on its own.
export function shouldAutoRework() {
  return false;
}

// Kept for report readers; no longer sent to Codex. States observations only.
export function reworkMessage(review = '') {
  return [
    '【交叉验收·客观记录】以下是另一模型按证据看到的记录，仅供参考，不由它下结论，也不要求照做。',
    '是否采纳、怎么改，由执行的人自己核对判断。',
    '',
    String(review || '').slice(0, 4000),
  ].join('\n');
}
