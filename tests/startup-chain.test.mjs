import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  taskActionIsStale,
  shortcutIsStale,
  TASK_NAME,
} from '../startup-chain.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = name => readFileSync(path.join(root, name), 'utf8');

test('task action pointing at the deleted VBS worker is stale', () => {
  assert.equal(taskActionIsStale({
    Execute: 'C:\\Windows\\System32\\wscript.exe',
    Arguments: '"C:\\Users\\x\\AppData\\Local\\Programs\\CodexCompanion\\Codex Companion Worker.vbs"',
  }), true);
});

test('task action using any .vbs argument is stale', () => {
  assert.equal(taskActionIsStale({ Execute: 'wscript.exe', Arguments: '"C:\\some\\Launcher.vbs"' }), true);
  assert.equal(taskActionIsStale({ Execute: 'cscript.exe', Arguments: '//B "C:\\some\\x.vbs"' }), true);
});

test('direct-PowerShell task action is stale (flashes Terminal every 5 minutes)', () => {
  assert.equal(taskActionIsStale({
    Execute: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    Arguments: '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\...\\Start Codex Companion.ps1" -NoBrowser',
  }), true);
  assert.equal(taskActionIsStale({
    Execute: 'powershell.exe',
    Arguments: '-NoProfile -WindowStyle Hidden -File "C:\\...\\Start Codex Companion.ps1" -NoBrowser',
  }), true);
  // Bypass/Hidden alone must not be treated as stale.
  assert.equal(taskActionIsStale({ Execute: 'powershell.exe', Arguments: '-ExecutionPolicy Bypass -WindowStyle Hidden -File x.ps1' }), false);
});

test('headless conhost task action is healthy (no Terminal flash)', () => {
  assert.equal(taskActionIsStale({
    Execute: 'C:\\Windows\\System32\\conhost.exe',
    Arguments: '--headless "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\...\\Start Codex Companion.ps1" -NoBrowser',
  }), false);
});

test('task action unreadable or missing is treated as healthy (no churn)', () => {
  assert.equal(taskActionIsStale(null), false);
  assert.equal(taskActionIsStale({}), false);
  assert.equal(taskActionIsStale({ Execute: 'powershell.exe' }), false);
});

test('desktop shortcut to the old VBS launcher is stale', () => {
  assert.equal(shortcutIsStale({
    TargetPath: 'C:\\Windows\\System32\\wscript.exe',
    Arguments: '"C:\\...\\Codex Companion Launcher.vbs"',
  }), true);
  assert.equal(shortcutIsStale({ TargetPath: 'powershell.exe', Arguments: '-File "C:\\a.vbs"' }), true);
});

test('direct-PowerShell shortcut is stale (flashes Terminal on double-click)', () => {
  assert.equal(shortcutIsStale({
    TargetPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    Arguments: '-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\...\\Start Codex Companion.ps1" -NoBrowser',
  }), true);
  assert.equal(shortcutIsStale(null), false);
});

test('headless conhost desktop shortcut with explicit resume is healthy', () => {
  assert.equal(shortcutIsStale({
    TargetPath: 'C:\\Windows\\System32\\conhost.exe',
    Arguments: '--headless "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\...\\Start Codex Companion.ps1" -NoBrowser -Resume',
  }), false);
});

test('desktop shortcut without -Resume is stale so a manual exit can be undone by a double-click (v1.0.113 regression)', () => {
  assert.equal(shortcutIsStale({
    TargetPath: 'conhost.exe',
    Arguments: '--headless ps.exe -File "Start Codex Companion.ps1" -NoBrowser',
  }), true);
  assert.match(read('Install Companion.ps1'), /-Resume/, 'desktop shortcut must pass -Resume');
});

test('automatic launch paths still respect a manual exit (v1.0.112 regression)', () => {
  // Self-heal task and update watchdog must NOT pass -Resume: only an
  // explicit user action may clear the manual-exit flag.
  const startup = read('Install Startup Task.ps1');
  const watchdog = read('Update Watchdog.ps1');
  assert.doesNotMatch(startup, /-Resume/);
  const code = watchdog.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /-Resume/);
  const starter = read('Start Codex Companion.ps1');
  const flagCheck = starter.indexOf('if (Test-ManualStop)');
  const healthyBranch = starter.indexOf('if (Test-HttpReady $healthUrl)');
  assert.ok(flagCheck >= 0 && flagCheck < healthyBranch);
});

test('install scripts no longer register wscript/VBS, and load PowerShell directly', () => {
  const startup = read('Install Startup Task.ps1');
  const companion = read('Install Companion.ps1');
  const portable = read('Install Portable.ps1');
  for (const source of [startup, companion, portable]) {
    assert.doesNotMatch(source, /New-ScheduledTaskAction[^\n]*wscript/i);
    assert.doesNotMatch(source, /TargetPath\s*=\s*[^#\n]*wscript\.exe/i);
    assert.doesNotMatch(source, /Join-Path[^\n]*'Codex Companion Worker\.vbs'/i);
    assert.match(source, /ExecutionPolicy Bypass/);
  }
  assert.match(startup, /Start Codex Companion\.ps1/);
  assert.match(portable, /Start Codex Companion\.ps1/);
  assert.match(startup, /--headless/);
  assert.match(startup, /conhost\.exe/);
});

test('portable installer extracts payload without PS5.1 Expand-Archive -Force crash', () => {
  // 2026-12-29：PS5.1 的 Expand-Archive -Force 会调用 .NET 三参 ExtractToDirectory 而抛
  // "找不到重载，参数计数为 3"，安装包在解包阶段中断（当时旧目录已被替换流程耗尽）。
  const portable = read('Install Portable.ps1');
  assert.doesNotMatch(portable, /Expand-Archive[^\r\n]*-Force/i);
  assert.match(portable, /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\(\$payload,\s*\$staging\)/);
});

test('widget launchers no longer spawn the VBS file', () => {
  const starter = read('Start Codex Companion.ps1');
  const desktop = read('desktop-client.mjs');
  const appPaths = read('app-paths.mjs');
  const cmd = read('Start Quota Widget.cmd');
  for (const source of [starter, desktop, appPaths, cmd]) {
    assert.doesNotMatch(source, /Launch Quota Widget\.vbs/);
  }
  const wrapper = read('Start Quota Widget.ps1');
  assert.match(wrapper, /Get-Content -Raw -Encoding UTF8/);
  assert.match(wrapper, /\[scriptblock\]::create/i);
  assert.match(desktop, /spawn\('powershell\.exe'/);
  assert.doesNotMatch(desktop, /spawn\('wscript\.exe'/);
});

test('installer payload carries no VBS but carries the new PowerShell launchers', () => {
  const build = read('Build Branded Installer.ps1');
  assert.doesNotMatch(build, /Launcher\.vbs|Worker\.vbs|Launch Quota Widget\.vbs/);
  assert.match(build, /Start Quota Widget\.ps1/);
  // The comma bug previously concatenated the last two entries into one string.
  assert.match(build, /'Desktop Retry Watcher\.ps1',\s*'Desktop Advance\.ps1',\s*'重新启动Companion\.bat',\s*\n\s*'LICENSE'/);
});

test('all VBS launchers are gone from the source tree', () => {
  for (const name of ['Codex Companion Launcher.vbs', 'Codex Companion Worker.vbs', 'Launch Quota Widget.vbs']) {
    assert.throws(() => read(name), /ENOENT/, `${name} should be removed`);
  }
});

test('server self-heals a stale chain once on startup', () => {
  const server = read('server.mjs');
  assert.match(server, /import \{ healStartupChain \}/);
  assert.match(server, /healStartupChain\(\{ sourceDir \}\)/);
  assert.equal(TASK_NAME, 'Codex Companion');
});

test('healthy backend still relaunches a dead widget (v1.0.111 regression)', () => {
  const starter = read('Start Codex Companion.ps1');
  // The healthy-backend early exit used to skip the widget entirely, so a
  // widget that died alone could never be healed by the 5-minute task/shortcut.
  const healthyBranch = starter.indexOf('if (Test-HttpReady $healthUrl)');
  const widgetCheck = starter.indexOf('Test-WidgetRunning', healthyBranch);
  const widgetLaunch = starter.indexOf('Start-WidgetProcess', healthyBranch);
  assert.ok(healthyBranch >= 0, 'healthy-backend branch must exist');
  assert.ok(widgetCheck > healthyBranch, 'healthy branch must check widget liveness');
  assert.ok(widgetLaunch > widgetCheck, 'healthy branch must relaunch a missing widget');
  // The liveness matcher must be built at runtime: a literal match string in
  // this launcher would match its own command line and can kill itself.
  assert.match(starter, /\$needle\s*=\s*'Quota'\s*\+\s*' Widget'/);
  assert.match(starter, /\.ProcessId\s*-ne\s*\$self/);
  assert.match(starter, /'\*CodexCompanion\*'\s*\+\s*\$needle/);
});

test('manual exit stays exited until an explicit resume (v1.0.112 regression)', () => {
  const starter = read('Start Codex Companion.ps1');
  const widget = read('Quota Widget WPF.ps1');
  const server = read('server.mjs');
  const resumeBat = read('重新启动Companion.bat');

  assert.match(starter, /\[switch\]\$Resume/);
  assert.match(starter, /manual-stop\.flag/);
  // The flag check must run before every auto-start path, including the
  // healthy-backend widget relaunch added in v1.0.112.
  const flagCheck = starter.indexOf('if (Test-ManualStop)');
  const healthyBranch = starter.indexOf('if (Test-HttpReady $healthUrl)');
  assert.ok(flagCheck >= 0 && flagCheck < healthyBranch, 'manual stop must win over auto-relaunch');
  assert.ok(starter.indexOf('Clear-ManualStop', flagCheck) > flagCheck, 'resume must clear the flag');

  assert.match(widget, /Set-ManualStopFlag 'widget-exit'/);
  assert.match(widget, /Set-ManualStopFlag 'companion-exit'/);
  assert.match(server, /path\.join\(appDir,'manual-stop\.flag'\)/);
  assert.match(resumeBat, /-Resume/);
  assert.match(read('Build Branded Installer.ps1'), /重新启动Companion\.bat/);
});

test('right-click menu shares one status request so the widget does not freeze', () => {
  const widget = read('Quota Widget WPF.ps1');
  const opened = widget.indexOf('$Menu.Add_Opened({$script:MenuOpen=$true;$st=Get-Status;');
  assert.ok(opened >= 0, 'menu open must fetch status once');
  const callback = widget.slice(opened, widget.indexOf('});', opened) + 3);
  assert.equal((callback.match(/Get-Status/g) || []).length, 1, 'only one network call when the menu opens');
  assert.match(widget, /\/api\/status" -TimeoutSec 2/);
  // Warm-up polling used to call the full Update-Widget on every 800 ms tick;
  // with a stuck backend that froze the UI for 25 * 4 s. It now stops as soon
  // as one status is available and gives up after 6 tries.
  assert.match(widget, /if\(\$null-ne\$script:Status\)\{\$Warm\.Stop\(\);return\}/);
});

test('update watchdog never stops the 5-minute self-heal task (v1.0.110 regression)', () => {
  const watchdog = read('Update Watchdog.ps1');
  // Stopping the scheduled task during an update once disabled self-heal forever
  // when the matching start failed, leaving a patched app with no backend.
  // Strip comments first so documentation about the old bug does not trip the check.
  const codeOnly = watchdog.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(codeOnly, /Stop-ScheduledTask/);
  assert.doesNotMatch(codeOnly, /Disable-ScheduledTask/);
  // It must launch the normal launcher directly instead.
  assert.match(watchdog, /Start-Process/);
  assert.match(watchdog, /Start Codex Companion\.ps1/);
  // Rollback material is only cleared after the new version is confirmed healthy.
  const successLog = watchdog.indexOf('SUCCESS new version');
  const clearState = watchdog.indexOf('Remove-Item -LiteralPath $stateFile');
  assert.ok(successLog >= 0 && clearState > successLog, 'state must be cleared only after health confirmation');
  // A failed rollback keeps the state for the next server boot to finish.
  assert.match(watchdog, /state kept for next boot/);
});
