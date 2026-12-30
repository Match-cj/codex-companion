import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrateTaskAdvanceDefault, TASK_ADVANCE_DEFAULT_VERSION } from '../caretaker.mjs';
import { validateNotificationSettings } from '../notification-settings.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = f => readFileSync(path.join(root, f), 'utf8');
const server = read('server.mjs');
const widget = read('Quota Widget WPF.ps1');
const ns = read('notification-settings.mjs');
const dashboard = read('dashboard.html');

// ---------- 任务完成自动推进默认关 + 一次性迁移 ----------

test('task advance default off: new config carries false and version marker', () => {
  assert.match(server, /caretakerNightPilotEnabled: false,/);
  assert.match(server, /taskAdvanceDefaultVersion: 0,/);
});

test('migrateTaskAdvanceDefault: old config with true is switched off once and tagged', () => {
  const m = migrateTaskAdvanceDefault({ caretakerNightPilotEnabled: true });
  assert.equal(m.caretakerNightPilotEnabled, false);
  assert.equal(m.taskAdvanceDefaultVersion, TASK_ADVANCE_DEFAULT_VERSION);
});

test('migrateTaskAdvanceDefault: tagged config is left alone (respects manual toggle)', () => {
  const tagged = { taskAdvanceDefaultVersion: TASK_ADVANCE_DEFAULT_VERSION, caretakerNightPilotEnabled: true };
  assert.deepEqual(migrateTaskAdvanceDefault(tagged), {});
});

test('migrateTaskAdvanceDefault: manual off already set is preserved', () => {
  assert.deepEqual(migrateTaskAdvanceDefault({ caretakerNightPilotEnabled: false }), { caretakerNightPilotEnabled: false, taskAdvanceDefaultVersion: TASK_ADVANCE_DEFAULT_VERSION });
});

test('server merges taskAdvanceMigration into config and writes back marker', () => {
  assert.match(server, /migrateTaskAdvanceDefault\(storedConfig\)/);
  assert.match(server, /\.\.\.taskAdvanceMigration/);
  assert.match(server, /taskAdvanceMigration\.taskAdvanceDefaultVersion/);
});

// ---------- 额度恢复续跑：接口可读写 + 状态暴露 ----------

test('notification settings whitelist accepts caretakerQuotaResumeEnabled', () => {
  assert.match(ns, /'caretakerQuotaResumeEnabled'/);
  assert.deepEqual(validateNotificationSettings({ caretakerQuotaResumeEnabled: false }).caretakerQuotaResumeEnabled, false);
  assert.deepEqual(validateNotificationSettings({ caretakerQuotaResumeEnabled: true }).caretakerQuotaResumeEnabled, true);
});

test('publicConfig and GET settings expose caretakerQuotaResumeEnabled', () => {
  const configBlock = server.slice(server.indexOf('function publicConfig()'), server.indexOf('function publicDiagnostics()'));
  assert.match(configBlock, /caretakerQuotaResumeEnabled: config\.caretakerQuotaResumeEnabled !== false/);
  assert.match(server, /caretakerQuotaResumeEnabled:config\.caretakerQuotaResumeEnabled!==false/);
});

// ---------- 主动切号省额度：接口可读写 + 状态暴露 ----------

test('notification settings whitelist accepts caretakerProactiveSwitch', () => {
  assert.match(ns, /'caretakerProactiveSwitch'/);
  assert.deepEqual(validateNotificationSettings({ caretakerProactiveSwitch: false }).caretakerProactiveSwitch, false);
  assert.deepEqual(validateNotificationSettings({ caretakerProactiveSwitch: true }).caretakerProactiveSwitch, true);
});

test('publicConfig and GET settings expose caretakerProactiveSwitch', () => {
  const configBlock = server.slice(server.indexOf('function publicConfig()'), server.indexOf('function publicDiagnostics()'));
  assert.match(configBlock, /caretakerProactiveSwitch: config\.caretakerProactiveSwitch !== false/);
  assert.match(server, /caretakerProactiveSwitch:config\.caretakerProactiveSwitch!==false/);
});

// ---------- 保留额度（caretakerWeeklyReserveEnabled）：默认关、可读写、切号判定按开关 ----------

test('notification whitelist accepts caretakerWeeklyReserveEnabled boolean', () => {
  assert.match(ns, /'caretakerWeeklyReserveEnabled'/);
  assert.equal(validateNotificationSettings({ caretakerWeeklyReserveEnabled: false }).caretakerWeeklyReserveEnabled, false);
  assert.equal(validateNotificationSettings({ caretakerWeeklyReserveEnabled: true }).caretakerWeeklyReserveEnabled, true);
  assert.throws(() => validateNotificationSettings({ caretakerWeeklyReserveEnabled: 'yes' }), /托管开关/);
});

test('caretakerWeeklyReserveEnabled defaults to false (reserve gate off by default)', () => {
  const configBlock = server.slice(server.indexOf('const defaultConfig'), server.indexOf('function publicConfig()'));
  assert.match(configBlock, /caretakerWeeklyReserveEnabled:\s*false/);
});

test('publicConfig and GET settings expose caretakerWeeklyReserveEnabled', () => {
  const configBlock = server.slice(server.indexOf('function publicConfig()'), server.indexOf('function publicDiagnostics()'));
  assert.match(configBlock, /caretakerWeeklyReserveEnabled: config\.caretakerWeeklyReserveEnabled === true/);
  assert.match(server, /caretakerWeeklyReserveEnabled:config\.caretakerWeeklyReserveEnabled===true/);
});

test('quota switch passes perWorkday=0 when reserve gate is off, else the configured number', () => {
  // 关：perWorkday 传 0（见底就切，不卡周额度）；开：传填的数字
  assert.match(server, /caretakerWeeklyReserveEnabled === true[\s\S]{0,120}caretakerWeeklyReservePerWorkday \?\? 10/);
  assert.match(server, /: 0;\s*\n\s*const common = \{/);
});

test('dashboard renders and saves caretakerWeeklyReserveEnabled', () => {
  assert.match(dashboard, /\$\('caretakerWeeklyReserveEnabled'\)\.checked=result\.caretakerWeeklyReserveEnabled===true/);
  assert.match(dashboard, /caretakerWeeklyReserveEnabled:\$\('caretakerWeeklyReserveEnabled'\)\.checked/);
});

test('dashboard renames weekly reserve to 保留额度 and explains the gate', () => {
  assert.match(dashboard, /<b>⑦ 保留额度<\/b>/);
  assert.match(dashboard, /这就(是之前挡住切号的那道闸|.*挡住切号)/);
});

// ---------- 右键托管子菜单七项（含保留额度）----------

test('widget caretaker submenu has seven switches wired to the right keys', () => {
  assert.match(widget, /\$script:CaretakerMenu\.Header='托管'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerNightPilotEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerQuotaEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerQuotaResumeEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerProactiveSwitch'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerAutoSchedule'/);
  assert.match(widget, /Set-CaretakerReserve \$true \$p/);
  assert.match(widget, /Set-CaretakerReserve \$false 0/);
  assert.match(widget, /"caretakerWeeklyReserveEnabled":true,"caretakerWeeklyReservePerWorkday"/);
});

test('widget reads all seven switch states from status config', () => {
  for (const key of ['caretakerEnabled','caretakerNightPilotEnabled','caretakerQuotaEnabled','caretakerQuotaResumeEnabled','caretakerProactiveSwitch','caretakerAutoSchedule','caretakerWeeklyReserveEnabled']) {
    assert.match(widget, new RegExp(`Properties\\['${key}'\\]`));
  }
});

// ---------- 完整页面托管区七项：与右键菜单对齐 ----------

test('dashboard caretaker section has seven switches incl. reserve', () => {
  for (const id of ['caretakerEnabled','caretakerQuota','caretakerPilot','caretakerQuotaResume','caretakerProactiveSwitch','caretakerAutoSchedule','caretakerWeeklyReserveEnabled']) {
    assert.match(dashboard, new RegExp(`id="${id}"`));
  }
});

test('dashboard renders and saves caretakerQuotaResumeEnabled and caretakerProactiveSwitch', () => {
  assert.match(dashboard, /\$\('caretakerQuotaResume'\)\.checked=result\.caretakerQuotaResumeEnabled!==false/);
  assert.match(dashboard, /caretakerQuotaResumeEnabled:\$\('caretakerQuotaResume'\)\.checked/);
  assert.match(dashboard, /\$\('caretakerProactiveSwitch'\)\.checked=result\.caretakerProactiveSwitch!==false/);
  assert.match(dashboard, /caretakerProactiveSwitch:\$\('caretakerProactiveSwitch'\)\.checked/);
});

test('dashboard explains each caretaker switch in plain language', () => {
  assert.match(dashboard, /任务完成自动推进<\/b>/);
  assert.match(dashboard, /主动切号省额度<\/b>/);
  assert.match(dashboard, /跟第③项的区别/);
  assert.match(dashboard, /到点自动开、过点自动关<\/b>/);
});

// ---------- 右键通知子菜单：9 项高频开关 + 全部设置入口 ----------

const notifyIds = ['quota_early','quota_reset_soon','quota_exhausted','quota_waste','auto_warmup','quota_expiry','task_completed','task_approval','task_stalled'];

test('widget notification submenu exists and writes shared notificationTypes', () => {
  assert.match(widget, /\$script:NotifyMenu\.Header='通知'/);
  assert.match(widget, /\$body='\{"notificationTypes":\{"'\+\$id/);
  assert.match(widget, /api\/notifications\/settings" -Method Post/);
});

test('widget notification submenu lists all nine high-frequency type ids', () => {
  for (const id of notifyIds) {
    assert.match(widget, new RegExp(`id='${id}'`));
  }
});

test('widget notification submenu reads switch states from settings rules', () => {
  assert.match(widget, /foreach\(\$r in \$st\.rules\)\{\$map\[\[string\]\$r\.id\]=\[bool\]\$r\.enabled\}/);
});

test('widget notification submenu has "all settings" entry opening the full page', () => {
  assert.match(widget, /全部通知设置…/);
  assert.match(widget, /\$notifyAll\.Add_Click\(\{Start-Process "http:\/\/127\.0\.0\.1:\$script:Port\/"\}\)/);
});

test('all nine widget notification ids are accepted by the settings whitelist', () => {
  for (const id of notifyIds) {
    assert.deepEqual(validateNotificationSettings({ notificationTypes: { [id]: false } }).notificationTypes[id], false);
    assert.deepEqual(validateNotificationSettings({ notificationTypes: { [id]: true } }).notificationTypes[id], true);
  }
});

test('dashboard still exposes the full notification table (20 types untouched)', () => {
  assert.match(dashboard, /result\.rules\.map\(rule=>/);
  assert.match(dashboard, /setNotificationType/);
});

test('widget keeps UTF-8 BOM', () => {
  const bytes = readFileSync(path.join(root, 'Quota Widget WPF.ps1'));
  assert.equal(bytes[0], 0xef);
  assert.equal(bytes[1], 0xbb);
  assert.equal(bytes[2], 0xbf);
});
