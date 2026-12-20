import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIntentPrompt, buildReviewPrompt, collectEvidence, collectNewFiles,
  readProjectBrief, extractBriefFact, appendBriefFact, callDeepSeek,
  formatReport, reviewVerdict, humanSummary, shouldAutoRework, reworkMessage,
  unverifiableCount, DEFAULT_MODEL, DEFAULT_ENDPOINT,
} from '../cross-review.mjs';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');

test('version bumped to 1.0.127', () => {
  assert.match(server, /const APP_VERSION = '1\.0\.127'/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.127');
});

test('intent prompt forces independent reading before any result exists', () => {
  const p = buildIntentPrompt({ prompt: '把登录页做成深色', cwd: 'D:/demo' });
  assert.match(p, /还没有看到任何结果/);
  assert.match(p, /验收标准/);
  assert.match(p, /不要写代码/);
  assert.match(p, /把登录页做成深色/);
  assert.match(p, /D:\/demo/);
});

test('review prompt forbids trusting Codex summary and empty claims', () => {
  const p = buildReviewPrompt({ prompt: '修 bug', finalText: '我已经修好了，测试都通过' });
  assert.match(p, /不许采信/);
  assert.match(p, /文件路径、行号/);
  assert.match(p, /未找到对应证据/);
  assert.match(p, /禁止输出/);
  assert.match(p, /看不到就写/);
});

test('review prompt includes evidence slots and truncates oversized diffs', () => {
  const huge = 'x'.repeat(50000);
  const p = buildReviewPrompt({ prompt: 'p', diff: huge, testHints: 'PASS 3 tests', finalText: 'done' });
  assert.match(p, /【实际改动·明细】/);
  assert.match(p, /【测试输出摘要】/);
  assert.ok(p.length <= 24000, 'prompt must stay bounded');
  assert.match(p, /PASS 3 tests/);
});

test('collectEvidence extracts only test-related lines and tolerates git failure', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args.join(' '));
    if (args.includes('--stat')) return cb(null, '1 file changed', '');
    cb(Error('not a git repo'), '', '');
  };
  const r = await collectEvidence({
    cwd: 'D:/demo',
    finalText: '做了登录页\nPASS 12 tests\n无关的一行\nFAIL 1 test',
    execFile,
  });
  assert.equal(r.diffStat, '1 file changed');
  assert.equal(r.diff, '');
  assert.equal(r.commits, '', 'git failure must not fabricate commit evidence');
  assert.match(r.testHints, /PASS 12 tests/);
  assert.match(r.testHints, /FAIL 1 test/);
  assert.doesNotMatch(r.testHints, /做了登录页/);
  assert.ok(calls.some(c => c.includes('diff --stat')));
});

test('collectEvidence skips git entirely without cwd', async () => {
  const r = await collectEvidence({ finalText: 'x', execFile: () => { throw Error('should not run'); } });
  assert.equal(r.diffStat, '');
  assert.equal(r.diff, '');
  assert.equal(r.commits, '');
});

test('committed work is collected as a bounded lead, never mistaken for this turn', async () => {
  const calls = [];
  const sample = '1d5e59a 2026-12-11 REPORT-002 record v12 deployment success\ndocs/plans/REPORT-002.md\n';
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args.join(' '));
    if (args.includes('diff') && args.includes('--stat')) return cb(null, '', '');
    if (args.includes('diff')) return cb(null, '', '');
    if (args.includes('log')) return cb(null, sample, '');
    cb(Error('unexpected'), '', '');
  };
  const r = await collectEvidence({ cwd: 'D:/repo', finalText: '', execFile });
  assert.match(r.commits, /1d5e59a 2026-12-11/);
  assert.match(r.commits, /docs\/plans\/REPORT-002\.md/);
  assert.ok(calls.some(c => c.includes(' log -') && c.includes('--name-only')), 'must ask for hash+date+files');
  assert.ok(calls.some(c => /log -(\d+)/.test(c)), 'commit list must be bounded');
  const p = buildReviewPrompt({ commits: r.commits, finalText: '' });
  assert.match(p, /【最近已提交记录/);
  assert.match(p, /只是一条线索，不是本轮成果的证明/);
  assert.match(p, /不许把它算作「本轮完成」/);
  assert.match(p, /1d5e59a 2026-12-11/);
});

test('real project: second-brain committed work is actually visible to the reviewer', async () => {
  // This is the exact failure the user saw: every report said "no evidence"
  // although the project commits each step. Falsifiable check on the real repo.
  const cwd = 'D:/Downloads/cj/second-brain';
  const { execFile } = await import('node:child_process');
  const r = await collectEvidence({ cwd, finalText: '', execFile });
  assert.match(r.commits, /[0-9a-f]{6,} \d{4}-\d{2}-\d{2} /, 'expected hash+date+subject from real git log');
  // 不绑定具体编号：外部 second-brain 仓库会持续提交新的 REPORT-00x，
  // 旧的 REPORT-002 会被挤出最近 6 条窗口。只要真实 REPORT 系列提交可见即达成初衷。
  assert.match(r.commits, /REPORT-00\d/, 'expected real committed REPORT work to show up');
  const p = buildReviewPrompt({ cwd, commits: r.commits, finalText: '' });
  assert.ok(p.includes(r.commits.slice(0, 120)), 'collected commits must reach the review prompt');
});

test('callDeepSeek sends key only in Authorization header and parses content', async () => {
  let seen;
  const fetchImpl = async (url, options) => {
    seen = { url, options };
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '验收结论：通过' } }] }),
    };
  };
  const out = await callDeepSeek({ key: 'sk-test-123', prompt: '请验收', fetchImpl });
  assert.equal(out, '验收结论：通过');
  assert.equal(seen.url, DEFAULT_ENDPOINT);
  assert.equal(seen.options.headers.authorization, 'Bearer sk-test-123');
  const body = JSON.parse(seen.options.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.match(body.messages[0].content, /独立.*核对员/);
  assert.doesNotMatch(body.messages[1].content, /sk-test-123/);
});

test('callDeepSeek rejects missing key and non-ok responses', async () => {
  await assert.rejects(() => callDeepSeek({ key: '', prompt: 'x', fetchImpl: async () => ({ ok: true }) }), /缺少/);
  await assert.rejects(() => callDeepSeek({
    key: 'sk-x', prompt: 'x',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
  }), /401/);
});

test('formatReport keeps two independent sections', () => {
  const r = formatReport({ intent: '我认为要做深色', review: '证据：文件第 3 行', taskId: 't-1' });
  assert.match(r, /一、开工前独立理解/);
  assert.match(r, /二、完工后证据验收/);
  assert.match(r, /t-1/);
});

test('reviewVerdict classifies evidence coverage, not a verdict', () => {
  assert.equal(reviewVerdict('三处未找到对应证据，一处未找到对应证据，一处无法验证'), 'fail');
  assert.equal(reviewVerdict('一项未找到对应证据'), 'conditional');
  assert.equal(reviewVerdict('四项都有证据'), 'pass');
  assert.equal(reviewVerdict('无法判断'), 'unknown');
});

test('server gates cross-review on key and never reviews failed tasks', () => {
  assert.match(server, /function crossReviewReady\(\)[\s\S]{0,200}readDeepSeekKey\(\)/);
  assert.match(server, /if \(resultType === 'task_completed'\) finishCrossReview/);
  assert.match(server, /crossReviewKeyReady: !!readDeepSeekKey\(\)/);
});

test('server starts independent reading on every turn, not just new tasks', () => {
  assert.match(server, /msg\.method === 'turn\/started'[\s\S]{0,400}startCrossReviewIntent/);
  assert.match(server, /if \(!crossReviewIntents\.has\(id\)\) startCrossReviewIntent/);
});

test('cross-review only writes the brief, never source files', () => {
  const source = readFileSync(new URL('../cross-review.mjs', import.meta.url), 'utf8');
  assert.match(source, /readProjectBrief/);
  assert.match(source, /appendBriefFact/);
  assert.match(source, /BRIEF_FILENAME/);
  assert.match(source, /PROJECT_BRIEF\.md/);
});

test('brief is read on both intent and review; new files collected on review', () => {
  assert.match(server, /buildIntentPrompt\(\{ prompt, cwd, brief \}\)/);
  assert.match(server, /collectNewFiles\(\{ cwd, execFile \}\)/);
  assert.match(server, /buildReviewPrompt\(\{ prompt, intent, cwd, brief, newFiles/);
  assert.match(server, /appendBriefFact\(\{ cwd, fact \}\)/);
});

test('intent/review prompts carry the brief as background, not a verdict', () => {
  const intent = buildIntentPrompt({ prompt: 'p', cwd: 'D:/demo', brief: '后续计划：接入飞书' });
  assert.match(intent, /【项目简报·仅作背景，不是结论】/);
  assert.match(intent, /后续计划：接入飞书/);
  const review = buildReviewPrompt({ prompt: 'p', brief: '约束：三端交付', newFiles: '--- new.mjs ---\ncode' });
  assert.match(review, /约束：三端交付/);
  assert.match(review, /【新增文件·git 未跟踪，git diff 看不到】/);
  assert.match(review, /--- new\.mjs ---/);
  assert.match(review, /【事实更新】/);
});

test('collectNewFiles skips sensitive paths and reads untracked source', async () => {
  const execFile = (cmd, args, opts, cb) => cb(null, 'src/new-feature.mjs\n.env\nconfig/token.json\nPROJECT_BRIEF.md\nREADME.md\n', '');
  const reads = [];
  const fsImpl = { readFile: async (p) => { reads.push(String(p)); return 'export const x = 1;'; } };
  const out = await collectNewFiles({ cwd: 'D:/proj', execFile, fsImpl });
  assert.match(out, /--- src\/new-feature\.mjs ---/);
  assert.doesNotMatch(out, /\.env/);
  assert.doesNotMatch(out, /token\.json/);
  assert.doesNotMatch(out, /--- PROJECT_BRIEF\.md ---/, 'brief is sent separately, never duplicated as a new file');
  assert.ok(reads.some(p => /new-feature\.mjs$/.test(p)));
  assert.ok(!reads.some(p => /\.env$/.test(p)), 'never read .env');
});

test('extractBriefFact drops empty notes and strips verdict text', () => {
  assert.equal(extractBriefFact('结论：通过\n【事实更新】新增验收模块，因后续要接飞书。\n【/事实更新】'), '新增验收模块，因后续要接飞书。');
  assert.equal(extractBriefFact('结论：通过\n【事实更新】无'), '');
  assert.equal(extractBriefFact('结论：通过'), '');
});

test('appendBriefFact keeps existing brief and appends only one dated line', async () => {
  const writes = [];
  const store = { 'D:/proj/PROJECT_BRIEF.md': '# 项目简报\n\n目标：做 App' };
  const norm = (p) => String(p).replace(/\\/g, '/');
  const fsImpl = {
    readFile: async (p) => { if (!(norm(p) in store)) throw Error('missing'); return store[norm(p)]; },
    writeFile: async (p, text) => { writes.push(text); store[norm(p)] = text; },
  };
  const ok = await appendBriefFact({ cwd: 'D:/proj', fact: '新增交叉验收，因要独立核对', fsImpl, now: new Date('2026-12-07T10:00:00Z') });
  assert.equal(ok, true);
  assert.match(writes[0], /目标：做 App/);
  assert.match(writes[0], /## 验收记录的事实/);
  assert.match(writes[0], /2026-12-07 新增交叉验收，因要独立核对/);
  await appendBriefFact({ cwd: 'D:/proj', fact: '第二条事实', fsImpl, now: new Date('2026-12-08T10:00:00Z') });
  assert.equal((writes[1].match(/## 验收记录的事实/g) || []).length, 1, 'section header added once');
  assert.match(writes[1], /2026-12-08 第二条事实/);
});

test('desktop tasks (Codex Desktop) trigger cross-review, not only Companion tasks', () => {
  assert.match(server, /desktopReviewPrompts = new Map\(\)/);
  assert.match(server, /desktopReviewedTurns = new Set\(\)/);
  assert.match(server, /desktopReviewPrompts\.set\(threadId, prior\)/);
  assert.match(server, /payload\.type === 'task_started'[\s\S]{0,900}startCrossReviewIntent\(`desktop:\$\{threadId\}`/);
  assert.match(server, /payload\.type === 'task_complete'[\s\S]{0,1200}finishCrossReview\(\{/);
  assert.match(server, /last_agent_message/);
  assert.match(server, /promptOverride \|\| task\?\.prompt/);
  assert.match(server, /desktopReviewedTurns\.has\(turnId\)/);
});

test('human summaries are plain, descriptive and never order a rework', () => {
  const pass = humanSummary({ verdict: 'pass', review: '有证据' });
  assert.match(pass, /不用管/);
  assert.doesNotMatch(pass, /【|##|文件路径|无法验证|返工/);
  const conditional = humanSummary({ verdict: 'conditional', review: '一项未找到对应证据' });
  assert.match(conditional, /没找到对应证据|自己核对/);
  assert.doesNotMatch(conditional, /##|返工/);
  const reworked = humanSummary({ verdict: 'fail', review: '结论：不通过' });
  assert.match(reworked, /没找到对应证据/);
  assert.doesNotMatch(reworked, /##|返工/);
  const inconclusive = humanSummary({ verdict: 'fail', review: '无法验证\n无法验证\n无法验证' });
  assert.match(inconclusive, /没找到可核对的记录|不算它没做/);
  assert.doesNotMatch(inconclusive, /返工/);
});

test('cross-review never auto-reworks under any verdict', () => {
  assert.equal(unverifiableCount('无法验证 xx 无法验证'), 2);
  assert.equal(unverifiableCount('结论：六条中五条无法验证，一条与改动矛盾'), 5, 'summary phrasing counts too');
  assert.equal(unverifiableCount('5 条无法验证'), 5);
  assert.equal(unverifiableCount('5 条未找到对应证据'), 5);
  assert.equal(shouldAutoRework({ verdict: 'fail', review: '结论：不通过\n某项没做到，证据：a.mjs:12' }), false);
  assert.equal(shouldAutoRework({ verdict: 'fail', review: '无法验证\n无法验证\n无法验证' }), false);
  assert.equal(shouldAutoRework({ verdict: 'pass', review: '通过' }), false);
  assert.equal(shouldAutoRework({ verdict: 'conditional', review: '有条件通过' }), false);
});

test('reference message is observational and leaves decisions to the executor', () => {
  const msg = reworkMessage('1. 某脚本无退出码');
  assert.match(msg, /客观记录/);
  assert.match(msg, /仅供参考/);
  assert.match(msg, /自己核对判断/);
  assert.match(msg, /某脚本无退出码/);
  assert.doesNotMatch(msg, /需返工|请逐条修正/);
});

test('user chat gets only a factual one-line summary; full report stays on disk', () => {
  assert.match(server, /交叉核对\$\{verdictLabel\}：\$\{summary\}（记录已存档）/);
  assert.match(server, /【\$\{project\}】/);
  assert.doesNotMatch(server, /await notify\(`\$\{header\}\n\$\{report\}/);
  assert.match(server, /cross-reviews/);
  assert.match(server, /await fs\.writeFile\(reportPath, report/);
  assert.doesNotMatch(server, /reworkAttempts\.set\(/);
  assert.doesNotMatch(server, /continueTask\(task, \[\{ type: 'text', text: reworkMessage/);
  assert.match(server, /crossReviewAutoRework: false/);
});

test('readProjectBrief is bounded and tolerates a missing file', async () => {
  const empty = await readProjectBrief('D:/none', { readFile: async () => { throw Error('missing'); } });
  assert.equal(empty, '');
  const long = await readProjectBrief('D:/proj', { readFile: async () => 'x'.repeat(9000) });
  assert.ok(long.length <= 4000);
});

// Regression: three root causes of the 18:27-18:40 notification flood.
test('old-session cwd is seeded from the file head, not the 1MB tail', () => {
  assert.match(server, /const headSize = Math\.min\(stat\.size, 64 \* 1024\)/);
  assert.match(server, /handle\.read\(head, 0, headSize, 0\)/);
  assert.match(server, /if \(event\?\.type === 'session_meta'\) observeSessionMeta\(event\.payload/);
});

test('placeholder turns like 继续 do not overwrite the real task context', () => {
  assert.match(server, /filler = \/\^\(继续\|往下推进/);
  assert.match(server, /if \(!filler \|\| prior\.length === 0\)/);
  assert.match(server, /prior\.push\(raw\.slice/);
  assert.match(server, /prior\.length > 5\) prior\.shift/);
  assert.match(server, /function desktopReviewText/);
});

test('review is debounced per thread and cancelled by a new turn', () => {
  assert.match(server, /DESKTOP_REVIEW_QUIET_MS = 3 \* 60 \* 1000/);
  assert.match(server, /cancelPendingDesktopReview\(threadId\)/);
  assert.match(server, /pending\.timer = setTimeout/);
  assert.match(server, /desktopReviewTimers\.set\(threadId, pending\)/);
  assert.match(server, /latestPrompt && pending\.finalText/);
});

test('restarting the service never backfills reviews from historical events', () => {
  assert.match(server, /function observeSessionActivity\(event, kind, threadId, cwd = '', allowReview = true\)/);
  assert.match(server, /allowReview && payload\.type === 'task_complete' && crossReviewReady\(\)/);
  assert.match(server, /observeSessionActivity\(event, kind, sessionThreadId\(file\), '', false\)/);
});

test('cross-review never sends findings back to Codex as an order', () => {
  assert.doesNotMatch(server, /continueTask\(task, \[\{ type: 'text', text: reworkMessage/);
  assert.match(server, /Cross-review never sends anything back to Codex/);
  assert.match(server, /await notify\(`【\$\{project\}】交叉核对/);
});
