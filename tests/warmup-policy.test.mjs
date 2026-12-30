import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { warmupDecision, autoWarmupDecision, describeWarmupWindow, windowStart } from '../warmup-policy.mjs';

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
  // 2026-12-17 精简：不再附「不会因预热提前」等解释性文字。
  assert.doesNotMatch(message, /不会因预热提前|从这次请求开始计时/);
  assert.match(describeWarmupWindow({}, { now }), /窗口时间还没读回来/);
});

test('live quota replaces the stale snapshot before auto warm-up decides', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  // Must refresh from the official endpoint with force=true (skip the 4-min cache),
  // and bail out on read failure instead of trusting the cached account.usage.
  assert.match(server, /readNativeUsage\(entry, true\)/);
  assert.match(server, /nativeAccountEntry\(id\)/);
  assert.match(server, /实时额度读不到/);
  assert.match(server, /本轮不靠旧快照放行/);
  // A stale "window_expired" snapshot must be skipped once the LIVE value says
  // the window is already running -- replay that exact case.
  const stale = { primary_used_percent: 0, primary_resets_at: nowSec - 5 * 60, primary_window_minutes: 300 };
  const live = { ...runningWindow }; // used=27, reset in 4h => genuinely running
  assert.equal(autoWarmupDecision({ usage: stale, now, lastAt: 0, accountName: 'test-account' }).action, 'run');
  assert.equal(autoWarmupDecision({ usage: live, now, lastAt: 0, accountName: 'test-account' }).reason, 'auto_window_running');
  assert.equal(autoWarmupDecision({ usage: live, now, lastAt: 0, accountName: 'test-account' }).action, 'skip');
});

test('auto warmup never warms a running window when the API reports an expired or missing reset', () => {
  // 真实事故 20:04：接口这一次读回过期 resetAt（或缺失），把 19:03 正在计时的窗口当空窗放行，
  // 白烧额度还刷通知。历史快照 / 二次确认里只要有一个未来 resetAt，就必须跳过。
  const expired = { primary_used_percent: 0, primary_resets_at: nowSec - 600, primary_window_minutes: 300 };
  const missing = { primary_used_percent: 0 };
  const knownFuture = nowSec + 4 * 3600; // 浮窗显示窗口还在计时

  assert.equal(autoWarmupDecision({ usage: expired, now, lastAt: 0, accountName: 'test-account' }).action, 'run');
  assert.equal(autoWarmupDecision({ usage: expired, now, lastAt: 0, accountName: 'test-account', lastKnownResetAt: knownFuture }).action, 'skip');
  assert.equal(autoWarmupDecision({ usage: expired, now, lastAt: 0, accountName: 'test-account', lastKnownResetAt: knownFuture }).reason, 'auto_known_window_running');
  assert.equal(autoWarmupDecision({ usage: missing, now, lastAt: 0, accountName: 'test-account', confirmResetAt: knownFuture }).action, 'skip');

  // 真·空窗（历史窗口也已过期）仍然放行，手动预热语义不变。
  const trulyIdle = autoWarmupDecision({ usage: expired, now, lastAt: 0, accountName: 'test-account', lastKnownResetAt: nowSec - 7200 });
  assert.equal(trulyIdle.action, 'run');
  assert.equal(trulyIdle.reason, 'auto_window_expired');

  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /lastKnownResetAt/);
  assert.match(server, /confirmResetAt/);
  assert.match(server, /放行前二次确认/);
});

test('warm-up feedback never claims a new window when verification says it did not start', () => {
  const notStarted = describeWarmupWindow(runningWindow, { now, name: 'test-account', started: false, reason: 'window_unchanged' });
  assert.doesNotMatch(notStarted, /从这次请求开始计时/);
  assert.match(notStarted, /没有从这次开始/);
  assert.match(notStarted, /本来就在计时/);
  assert.match(notStarted, /重置时间没变/);
  const started = describeWarmupWindow(runningWindow, { now, name: 'test-account', started: true, reason: 'window_started' });
  assert.match(started, /5 小时窗口 .* 开始 · .* 重置/);
  assert.doesNotMatch(started, /从这次请求开始计时|不会因预热提前/);
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /started: verdict\.started, reason: verdict\.reason/);
});

test('both server warm-up endpoints log the decision and verify the window afterwards', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /import \{[^}]*warmupDecision[^}]*\} from '\.\/warmup-policy\.mjs'/);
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
  const choice = widget.indexOf('$choice=Show-WidgetConfirm', shown);
  const unlock = widget.indexOf('$script:ModalInProgress=$false', shown);
  assert.ok(shown > 0 && lock > shown && choice > lock && unlock > choice, 'modal lock must wrap the confirm dialog');
  // 切换账号确认框（v1.0.152）也改成同款卡片弹窗，同样被 ModalInProgress 罩住。
  const switchShown = widget.indexOf("Trace-WidgetSwitch 'confirmation_shown'");
  const switchLock = widget.indexOf('$script:ModalInProgress=$true', switchShown);
  const switchChoice = widget.indexOf('Show-WidgetConfirm', switchShown);
  const switchUnlock = widget.indexOf('$script:ModalInProgress=$false', switchShown);
  assert.ok(switchShown > 0 && switchLock > switchShown && switchChoice > switchLock && switchUnlock > switchChoice, 'switch confirm must be shielded too');
  assert.doesNotMatch(widget, /\[Windows\.MessageBox\]::Show\(\$owner,/);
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

test('auto warmup only fires on genuinely idle accounts and respects the cooldown', () => {
  assert.equal(autoWarmupDecision({ usage: runningWindow, now, intervalMinutes: 30 }).action, 'skip');
  assert.equal(autoWarmupDecision({ usage: runningWindow, now, intervalMinutes: 30 }).reason, 'auto_window_running');
  const idle = { primary_used_percent: 0, secondary_used_percent: 20 };
  assert.equal(autoWarmupDecision({ usage: idle, now, intervalMinutes: 30 }).action, 'run');
  const throttled = autoWarmupDecision({ usage: idle, now, lastAt: now - 10 * 60000, intervalMinutes: 30, accountName: '设计二组' });
  assert.equal(throttled.action, 'skip');
  assert.equal(throttled.reason, 'auto_throttled');
  assert.match(throttled.message, /20 分钟内不再重复/);
  assert.equal(autoWarmupDecision({ usage: { ...idle, lastAt: now - 31 * 60000 }, now, lastAt: now - 31 * 60000, intervalMinutes: 30 }).action, 'run');
  const exhausted = autoWarmupDecision({ usage: { ...idle, secondary_used_percent: 100 }, now });
  assert.equal(exhausted.action, 'skip');
  assert.equal(exhausted.reason, 'auto_weekly_exhausted');
});

test('auto warmup never inherits the manual-only stale-window放行 (2026-12-15 刷屏根因)', () => {
  // 真实事故：test-account 窗口一直在计时（13:59 重置），但自动巡检读到的额度快照滞后、
  // primary_used_percent=0（或缺失），warmupDecision 会误判成 window_running_idle 并 allow。
  // 自动预热必须挡住这条，否则每 30 分钟白发一次请求 + 刷一条通知。
  const staleFull = { ...runningWindow, primary_used_percent: 0 };
  const auto = autoWarmupDecision({ usage: staleFull, now, accountName: 'test-account' });
  assert.equal(auto.action, 'skip');
  assert.equal(auto.reason, 'auto_window_running_idle');
  assert.match(auto.message, /快照滞后/);
  assert.match(auto.message, /test-account/);
  const staleMissing = { ...runningWindow, primary_used_percent: undefined };
  assert.equal(autoWarmupDecision({ usage: staleMissing, now }).reason, 'auto_window_running_idle');
  // 手动预热对同一个账号仍要放行——这条修复不能影响「空账号点预热」的老逻辑。
  assert.equal(warmupDecision(staleFull, { now }).action, 'allow');
  assert.equal(warmupDecision(staleFull, { now }).reason, 'window_running_idle');
});

test('auto warmup stays silent when nothing actually fired (no notification spam)', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /if \(!done\.length\) return;/);
  assert.match(server, /没有真正发出预热就完全静默/);
  // 跳过决策仍要逐条留痕，方便事后查账。
  assert.match(server, /自动预热跳过 \$\{name\}：5h 已用/);
});

test('auto warmup is a guarded opt-in that never touches the desktop window', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const settings = fs.readFileSync(new URL('../notification-settings.mjs', import.meta.url), 'utf8');
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  const dashboard = fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
  assert.match(server, /autoWarmupEnabled: false/);
  assert.match(server, /async function checkAutoWarmup\(\)/);
  assert.match(server, /autoWarmupInFlight/);
  assert.match(server, /checkAutoWarmup\(\)\.catch/);
  assert.match(server, /account\.is_active !== true && String\(account\.id \|\| ''\)/);
  assert.match(server, /if \(!candidates\.length\) return;/);
  assert.match(server, /warmupNativeAccount\(id\)/);
  assert.match(server, /appName: '自动预热'/);
  assert.match(settings, /autoWarmupIntervalMinutes[\s\S]{0,200}5～240/);
  assert.match(widget, /function Show-WidgetConfirm\(/);
  assert.match(widget, /function Show-WidgetNotice\(\[string\]\$message,\[double\]\$seconds=5,\[string\]\$titleText/);
  assert.match(widget, /\$btnOk\.Add_Click\(\{\$script:WidgetConfirmResult=\$true/);
  assert.match(widget, /\$script:AutoWarmItem\.IsCheckable=\$true/);
  assert.match(widget, /\{"autoWarmupEnabled":true\}/);
  assert.match(dashboard, /id="autoWarmupEnabled"/);
  assert.match(dashboard, /id="autoWarmupInterval"/);
  assert.match(dashboard, /不会让额度重置得更快/);
});

test('widget, server and package versions stay aligned', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.152');
  assert.match(server, /const APP_VERSION = '1\.0\.152'/);
  assert.match(widget, /\$script:AppVersion='1\.0\.152'/);
});
