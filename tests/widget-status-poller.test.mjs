import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const router = fs.readFileSync(new URL('../codex-router.mjs', import.meta.url), 'utf8');
const usage = fs.readFileSync(new URL('../deepseek-usage.mjs', import.meta.url), 'utf8');

const pollerBlock = widget.slice(widget.indexOf('function Start-StatusPoller{'), widget.indexOf('function Get-ApiErrorMessage('));
const updateBlock = widget.slice(widget.indexOf('function Update-Widget{'), widget.indexOf('function Close-Detail('));

test('widget polls /api/status on a background thread and UI only reads the cached snapshot', () => {
  // 后台轮询器：同步哈希表 + 独立 runspace，UI 线程不再同步等 HTTP。
  assert.match(pollerBlock, /function Start-StatusPoller\{/);
  assert.match(pollerBlock, /\[hashtable\]::Synchronized\(/);
  assert.match(pollerBlock, /\[powershell\]::Create\(\)/);
  assert.match(pollerBlock, /\$ps\.BeginInvoke\(\)/);
  assert.match(pollerBlock, /api\/status/);
  // UI 线程的 Get-Status 先读缓存并本地解析；缓存已有数据时不再自己去发请求。
  const getStatus = pollerBlock.slice(pollerBlock.indexOf('function Get-Status{'));
  assert.match(getStatus, /\$sync=\$script:StatusSync/);
  assert.match(getStatus, /\$raw=\[string\]\$sync\.Raw/);
  assert.match(getStatus, /ConvertFrom-Json/);
  assert.match(getStatus, /if\(\[double\]\$sync\.At-gt 0\)\{return \$null\}/);
  // 只有后台还没启动的兜底路径才允许同步请求。
  const fallbackAt = getStatus.indexOf('try{Invoke-RestMethod');
  assert.ok(fallbackAt > getStatus.indexOf('if([double]$sync.At-gt 0)'), 'sync fallback must be the last resort');
  // 轮询器只在非自检模式启动，自检仍然走可证伪的假数据。
  assert.match(widget, /if\(-not\$SelfTest\)\{Start-StatusPoller\}/);
  assert.match(getStatus, /if\(\$SelfTest\)\{/);
});

test('post-action UI updates re-poll immediately and re-render once fresh data lands without blocking', () => {
  assert.match(updateBlock, /function Update-Widget\{\s*\n\s*param\(\[switch\]\$NoPoke\)/);
  assert.match(updateBlock, /if\(-not\$NoPoke\)\{Arm-StatusReupdate\}/);
  // 定时器重绘用 -NoPoke，防止「重绘→再取→再重绘」死循环。
  assert.match(widget, /\$script:StatusReupdateTimer\.Add_Tick\(\{[\s\S]{0,400}Update-Widget -NoPoke/);
  assert.match(widget, /function Arm-StatusReupdate\{[\s\S]{0,400}\$script:StatusSync\.Poke=\$now/);
  // 关窗时通知后台线程退出。
  assert.match(widget, /if\(\$null-ne\$script:StatusSync\)\{\$script:StatusSync\.Stop=\$true\}/);
});

test('server records event-loop stalls and slow sync operations for future diagnosis', () => {
  assert.match(server, /import \{ startPerfLagWatch, setPerfPhase, noteSlowOp \} from '\.\/perf-lag\.mjs';/);
  assert.match(server, /const perfLagWatch = startPerfLagWatch\(\{ logPath: path\.join\(appDir, 'perf-lag\.log'\) \}\);/);
  assert.match(server, /noteSlowOp\('deepseek-usage', performance\.now\(\) - usageStartedAt/);
  // 会话日志增量解析：按偏移只读追加段。
  assert.match(usage, /function appendParseSessionFile\(/);
  assert.match(usage, /const lastNewline = slice\.lastIndexOf\(0x0A\)/);
  assert.match(usage, /if \(entry && size > entry\.offset\) updated = appendParseSessionFile/);
  assert.match(router, /noteSlowOp\('router-body'/);
});
