import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildWatchdogLaunch, watchdogStarted } from '../restart-guard.mjs';

const winDir = 'C:\\Windows';
const stageDir = 'C:\\Users\\t\\AppData\\Local\\Temp\\CodexCompanionUpdate\\v1.0.115-1';
const installDir = 'C:\\Users\\t\\AppData\\Local\\Programs\\CodexCompanion';

test('watchdog launch uses ABSOLUTE conhost + powershell, never a bare name (v1.0.115 regression)', () => {
  const plan = buildWatchdogLaunch({ winDir, stageDir, installDir, targetVersion: '1.0.115', port: 17841 });
  assert.equal(plan.file, 'C:\\Windows\\System32\\conhost.exe');
  assert.equal(plan.powershell, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.ok(path.win32.isAbsolute(plan.file));
  assert.ok(path.win32.isAbsolute(plan.powershell));
  assert.ok(path.win32.isAbsolute(plan.script));
  assert.equal(plan.args[0], '--headless');
  assert.ok(plan.args[1].includes(plan.powershell), 'powershell path must be absolute in args');
  assert.ok(plan.args.some((a) => a.includes('Update Watchdog.ps1')));
  assert.ok(plan.args.some((a) => a.includes('-TargetVersion 1.0.115')));
  assert.ok(plan.args.some((a) => a.includes('-Port 17841')));
  // The exact bug: a bare "powershell.exe" as the spawn target.
  assert.notEqual(plan.file.toLowerCase(), 'powershell.exe');
});

test('watchdog heartbeat only counts a FRESH start line for THIS version', () => {
  const marker = '=== watchdog start target=1.0.115 install=C:\\x port=17841 ===';
  assert.equal(watchdogStarted('', marker, '1.0.115'), true);
  assert.equal(watchdogStarted('', marker, '1.0.114'), false, 'old version line must not confirm');
  assert.equal(watchdogStarted(marker, marker, '1.0.115'), false, 'no new bytes = no heartbeat');
  assert.equal(watchdogStarted('older line\n', 'older line\n' + marker, '1.0.115'), true);
  assert.equal(watchdogStarted(marker, 'totally different log', '1.0.115'), false, 'rotated log must not confirm');
});

test('server spawns watchdog absolutely, handles spawn error, confirms heartbeat, and rolls back', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /buildWatchdogLaunch/, 'must use absolute-path launch builder');
  assert.match(server, /child\.on\('error'/, 'must observe spawn errors');
  assert.match(server, /watchdogStarted\(/, 'must require a watchdog heartbeat');
  assert.match(server, /看门狗无心跳/, 'must log a missing heartbeat');
  assert.doesNotMatch(server, /spawn\('powershell\.exe'/, 'bare powershell spawn must be gone');
  // On a failed restart the replaced files must be restored before returning.
  const restartBlock = server.slice(server.indexOf('const watchdogOk = await scheduleRestart'), server.indexOf('const watchdogOk = await scheduleRestart') + 1200);
  assert.match(restartBlock, /fs\.copyFile\(backup/, 'must restore files from backup on failed restart');
  assert.match(restartBlock, /fs\.rm\(updateStatePath/, 'must clear update state on failed restart');
});

test('versions stay aligned across server, widget and package', () => {
  const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const widget = fs.readFileSync(new URL('../Quota Widget WPF.ps1', import.meta.url), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.0.115');
  assert.match(server, /const APP_VERSION = '1\.0\.115'/);
  assert.match(widget, /\$script:AppVersion='1\.0\.115'/);
});
