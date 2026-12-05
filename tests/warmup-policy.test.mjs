import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { warmupDecision, describeWarmupWindow, windowStart } from '../warmup-policy.mjs';

const HOUR = 3600;
const nowSec = 1_794_360_000;
const now = nowSec * 1000;
const runningWindow = {
  primary_used_percent: 27,
  primary_window_minutes: 300,
  primary_resets_at: nowSec + 4 * HOUR,
  secondary_used_percent: 53,
  observed_at: nowSec - 60,
};

test('a running 5-hour window is never warmed up again', () => {
  const decision = warmupDecision(runningWindow, { now, accountName: '设计二组' });
  assert.equal(decision.action, 'skip');
  assert.equal(decision.reason, 'window_running');
  assert.equal(decision.resetAt, runningWindow.primary_resets_at);
  assert.equal(decision.startedAt, runningWindow.primary_resets_at - 300 * 60);
  assert.match(decision.message, /不能提前重置/);
  assert.match(decision.message, /没消耗额度/);
  assert.match(decision.message, /设计二组/);
});

test('a full quota with a stale future reset is not skipped -- clicking 预热 must do something', () => {
  const full = { ...runningWindow, primary_used_percent: 0 };
  const decision = warmupDecision(full, { now, accountName: '品牌组' });
  assert.equal(decision.action, 'allow');
  assert.equal(decision.reason, 'window_running_idle');
  assert.match(decision.message, /额度是满的/);
  assert.match(decision.message, /核对/);
  assert.match(decision.message, /品牌组/);
  const unknown = { ...runningWindow, primary_used_percent: undefined };
  assert.equal(warmupDecision(unknown, { now }).action, 'allow');
});

test('exhausted 5-hour quota, exhausted weekly quota and unreadable usage are skipped too', () => {
  assert.equal(warmupDecision({ ...runningWindow, primary_used_percent: 100 }, { now }).reason, 'five_hour_exhausted');
  assert.equal(warmupDecision({ ...runningWindow, secondary_used_percent: 100 }, { now }).reason, 'weekly_exhausted');
  assert.equal(warmupDecision({ ...runningWindow, error: 'fetch failed' }, { now }).reason, 'usage_error');
  for (const usage of [
    { ...runningWindow, primary_used_percent: 100 },
    { ...runningWindow, secondary_used_percent: 100 },
    { ...runningWindow, error: 'fetch failed' },
  ]) {
    const decision = warmupDecision(usage, { now });
    assert.equal(decision.action, 'skip');
    assert.match(decision.message, /跳过/);
  }
});

test('an expired window or a missing reset timestamp still allows a warm-up', () => {
  const expired = warmupDecision({ ...runningWindow, primary_resets_at: nowSec - 60 }, { now });
  assert.equal(expired.action, 'allow');
  assert.equal(expired.reason, 'window_expired');
  const missing = warmupDecision({ primary_used_percent: 0 }, { now });
  assert.equal(missing.action, 'allow');
  assert.equal(missing.reason, 'no_window');
  assert.equal(missing.resetAt, 0);
});

test('window start and feedback use the real reset timestamp', () => {
  assert.equal(windowStart(runningWindow), runningWindow.primary_resets_at - 300 * 60);
  const message = describeWarmupWindow(runningWindow, { now, name: '设计二组' });
  assert.match(message, /设计二组/);
  assert.match(message, /5 小时窗口 .* 开始 · .* 重置/);
  assert.match(message, /不会因预热提前/);
  assert.match(describeWarmupWindow({}, { now }), /窗口时间还没读回来/);
});

test('both server warm-up endpoints log the decision and verify the window afterwards', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{ warmupDecision \} from '\.\/warmup-policy\.mjs'/);
  assert.match(server, /import \{ verifyWarmupWindow, isTransientWarmupError \} from '\.\/warmup-verify\.mjs'/);
  assert.match(server, /const warmupLogPath = path\.join\(appDir, 'warmup\.log'\)/);
  assert.match(server, /const before=\{\.\.\.\(account\.usage\|\|\{\}\)\}/);
  assert.match(server, /verifyWarmupWindow\(before,after/);
  assert.match(server, /appendWarmupLog\(`收到预热请求/);
  assert.match(server, /ok:verdict\.started/);
  assert.match(server, /warmupLogPath,/);
  assert.doesNotMatch(server, /5 小时窗口已开始计时/);
});

test('widget lets a full-quota account warm up even with a stale reset timestamp', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  assert.match(widget, /function Get-WarmupAdvice/);
  assert.match(widget, /function Get-WindowTooltip/);
  assert.match(widget, /\$warmItem\.IsEnabled=\$false;\$warmItem\.Header=\$advice\.Menu/);
  assert.match(widget, /\$fiveBox\.ToolTip=Get-WindowTooltip \$a 'primary'/);
  assert.match(widget, /if\(\$advice\.Skip\)\{/);
  assert.match(widget, /\[Windows\.MessageBox\]::Show\(\$advice\.Text,'预热已跳过','OK','Information'\)|\$script:ModalInProgress=\$true[\s\S]{0,120}预热已跳过/);
  assert.match(widget, /if\(\$used-le 0\)/);
  assert.match(widget, /额度满格 · 点预热核对窗口/);
  assert.match(widget, /-TimeoutSec 240/);
  assert.match(widget, /\$result\.ok-eq\$false/);
  assert.match(widget, /预热没有成功/);
  assert.doesNotMatch(widget, /让 5 小时额度窗口从现在开始计时/);
});

test('widget traces every warmup step so a silent click is diagnosable', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  // 用户点了「是」却查不到卡在哪一步的根因：预热链路没有任何记录。
  // 菜单点击→判定跳过→弹确认→选择结果→请求发出→响应→失败，每步都必须留痕。
  for (const stage of [
    'warmup_menu_clicked',
    'warmup_skipped_by_advice',
    'warmup_confirm_shown',
    'warmup_confirm_result',
    'warmup_cancelled',
    'warmup_request_started',
    'warmup_request_response',
    'warmup_failed',
    'warmup_ignored_busy',
  ]) {
    assert.match(widget, new RegExp(`Trace-WidgetSwitch '${stage}'`), `missing trace stage: ${stage}`);
  }
  assert.match(widget, /Trace-WidgetSwitch 'warmup_confirm_result' \$tag \("result=\$choice value=\$\(\[int\]\$choice\)/);
  assert.match(widget, /Trace-WidgetSwitch 'warmup_request_response' \$job\.Tag \("ok=\$\(\$result\.ok\)/);
});

test('warmup request runs off the UI thread so the widget never shows Not Responding', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  // 2026-12-05 实测：同步 Invoke-RestMethod -TimeoutSec 210 在 UI 线程等 14 秒，窗口被系统标成「未响应」。
  // 根因收口：请求在后台 runspace（BeginInvoke）发起，界面线程只用 DispatcherTimer 轮询 IsCompleted/EndInvoke。
  assert.match(widget, /\$ps=\[powershell\]::Create\(\)/);
  assert.match(widget, /\.AddArgument\(\[int\]\$script:Port\)\.AddArgument\(\[string\]\$payload\)/);
  assert.match(widget, /\$script:WarmupJob=@\{PowerShell=\$ps;Async=\$ps\.BeginInvoke\(\);Tag=\$tag\}/);
  assert.match(widget, /function Complete-WarmupJob\{/);
  assert.match(widget, /if\(-not \$job\.Async\.IsCompleted\)\{return\}/);
  assert.match(widget, /\$out=\$job\.PowerShell\.EndInvoke\(\$job\.Async\)/);
  assert.match(widget, /\$script:WarmupPollTimer\.Add_Tick\(\{Complete-WarmupJob\}\)/);
  // UI 线程里绝不能再出现同步打预热端点的调用。
  assert.doesNotMatch(widget, /Invoke-RestMethod "http:\/\/127\.0\.0\.1:\$script:Port\/api\/accounts\/warmup"/);
  // 自检必须可证伪：该断言为假时整份自测直接失败。
  assert.match(widget, /WarmupAsyncPass=\$warmupAsyncPass/);
  assert.match(widget, /-not\$warmupAsyncPass -or -not\$topmostRestored/);
});

test('confirm dialog is shielded from the global outside-click hook so Yes is not swallowed', () => {
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  // 2026-12-05 16:02 实测：预热确认框弹出时 OutsideTimer 把「在确认框上点是」判成面板外点击，
  // 触发 Close-Detail 连带把 MessageBox 打成 No，请求没发。切换账号因为有 SwitchInProgress 锁 42/42 成功。
  // 根因收口：弹框前设 ModalInProgress，两个全局钩子都检查它，finally 必须解锁。
  assert.match(widget, /\$script:ModalInProgress=\$false;/);
  assert.match(widget, /function Ensure-WidgetTopmost\{[\s\S]{0,120}\$script:ModalInProgress\)/);
  assert.match(widget, /function Handle-OutsidePointerDown\(\$cursor\)\{[\s\S]{0,160}\$script:ModalInProgress\)/);
  const shown = widget.indexOf("Trace-WidgetSwitch 'warmup_confirm_shown'");
  const lock = widget.indexOf('$script:ModalInProgress=$true', shown);
  const choice = widget.indexOf('$choice=[Windows.MessageBox]::Show($owner', shown);
  const unlock = widget.indexOf('$script:ModalInProgress=$false', shown);
  assert.ok(shown > 0 && lock > shown && choice > lock && unlock > choice, 'modal lock must wrap the confirm dialog');
  assert.match(widget, /\$owner=if\(\$null-ne\$script:Detail -and \$script:Detail\.IsVisible\)\{\$script:Detail\}else\{\$Window\}/);
  assert.match(widget, /finally\{\$script:ModalInProgress=\$false;\$script:WarmupInProgress=\$false/);
});

test('server logs warmup HTTP request before any validation so rejected clicks are visible', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /appendWarmupLog\(`收到预热 HTTP 请求：confirm=/);
  assert.match(server, /预热被拒：缺少确认字段/);
  assert.match(server, /预热被拒：找不到账号/);
  // 留痕必须发生在校验抛错之前，否则失败路径依然查不到。
  const httpLog = server.indexOf('收到预热 HTTP 请求：confirm=');
  const confirmGuard = server.indexOf('预热被拒：缺少确认字段');
  assert.ok(httpLog > 0 && confirmGuard > httpLog, 'HTTP log must precede validation');
});

test('dashboard states the verified result and the log path', () => {
  const dashboard = fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
  assert.doesNotMatch(dashboard, /从现在开始计时/);
  assert.match(dashboard, /额度满格但还显示旧窗口时间时也能点/);
  assert.match(dashboard, /CodexCompanion\\warmup\.log/);
  assert.match(dashboard, /result\.ok===false/);
});

test('widget, server and package versions stay aligned', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.72');
  assert.match(server, /const APP_VERSION = '1\.0\.72'/);
  assert.match(widget, /\$script:AppVersion='1\.0\.72'/);
});
