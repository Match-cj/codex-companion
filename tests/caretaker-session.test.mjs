import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  applySessionLimitOnSettingsChange,
  caretakerSessionDue,
  describeSessionLimit,
  formatSessionRemaining,
  sessionEndsAt,
  sessionRemaining,
} from '../caretaker-session.mjs';
import { validateNotificationSettings } from '../notification-settings.mjs';

// 2026-12-26 21:30 北京时间 = 13:30 UTC
const NOW = Date.UTC(2026, 11, 26, 13, 30);

test('sessionEndsAt: hours mode adds exact minutes', () => {
  assert.equal(sessionEndsAt({ caretakerSessionLimitMinutes: 240 }, NOW), NOW + 240 * 60000);
  assert.equal(sessionEndsAt({ caretakerSessionLimitMinutes: 0, caretakerSessionUntil: '' }, NOW), 0);
});

test('sessionEndsAt: until mode uses Asia/Shanghai and rolls to tomorrow when passed', () => {
  assert.equal(sessionEndsAt({ caretakerSessionUntil: '23:30' }, NOW), NOW + 120 * 60000);
  assert.equal(sessionEndsAt({ caretakerSessionUntil: '20:00' }, NOW), NOW + 22.5 * 3600000);
  // 跨午夜：北京时间 00:30，设到 08:00 → 7.5 小时后
  const late = Date.UTC(2026, 11, 26, 16, 30); // 北京 12-27 00:30
  assert.equal(sessionEndsAt({ caretakerSessionUntil: '08:00' }, late), late + 7.5 * 3600000);
});

test('formatSessionRemaining is human readable', () => {
  assert.equal(formatSessionRemaining(200 * 60000), '3小时20分');
  assert.equal(formatSessionRemaining(120 * 60000), '2小时');
  assert.equal(formatSessionRemaining(45 * 60000), '45分');
  assert.equal(formatSessionRemaining(0), '不到 1 分');
});

test('caretakerSessionDue only fires when enabled + endsAt reached', () => {
  const cfg = { caretakerEnabled: true, caretakerSessionLimitEndsAt: NOW + 60000, caretakerSessionLimitStartedAt: NOW - 3 * 3600000 };
  assert.equal(caretakerSessionDue(cfg, NOW).due, false);
  assert.equal(caretakerSessionDue(cfg, NOW + 60000).due, true);
  assert.equal(caretakerSessionDue({ ...cfg, caretakerEnabled: false }, NOW + 60000).due, false);
  assert.equal(caretakerSessionDue({ ...cfg, caretakerSessionLimitEndsAt: 0 }, NOW + 60000).due, false);
});

test('applySessionLimitOnSettingsChange writes/deletes endsAt and enforces mutual exclusion', () => {
  const base = { caretakerEnabled: false, caretakerSessionLimitMinutes: 0, caretakerSessionUntil: '' };
  const opened = applySessionLimitOnSettingsChange(base, { caretakerEnabled: true, caretakerSessionLimitMinutes: 240 }, NOW);
  assert.equal(opened.caretakerSessionLimitEndsAt, NOW + 240 * 60000);
  assert.equal(opened.caretakerSessionLimitStartedAt, NOW);
  assert.equal(opened.caretakerSessionUntil, '');

  const openedCfg = { ...base, caretakerEnabled: true, ...opened };
  const closed = applySessionLimitOnSettingsChange(openedCfg, { caretakerEnabled: false }, NOW + 1000);
  assert.equal(closed.caretakerSessionLimitEndsAt, 0);
  assert.equal(closed.caretakerSessionLimitStartedAt, 0);

  const switched = applySessionLimitOnSettingsChange(openedCfg, { caretakerSessionUntil: '23:30' }, NOW + 1000);
  assert.equal(switched.caretakerSessionLimitMinutes, 0);
  assert.equal(switched.caretakerSessionLimitEndsAt, NOW + 120 * 60000);

  // 自动排程开的那次不受本次时长约束
  const auto = applySessionLimitOnSettingsChange({ ...base, caretakerEnabled: true }, { caretakerSessionLimitMinutes: 60 }, NOW, { autoOpened: true });
  assert.equal(Object.hasOwn(auto, 'caretakerSessionLimitEndsAt'), false);
  assert.equal(sessionRemaining({ ...base, caretakerSessionLimitMinutes: 60 }, NOW), 0);
});

test('describeSessionLimit reflects hours / until / unlimited', () => {
  assert.equal(describeSessionLimit({ caretakerSessionLimitMinutes: 240 }), '4 小时');
  assert.equal(describeSessionLimit({ caretakerSessionLimitMinutes: 90 }), '90 分钟');
  assert.equal(describeSessionLimit({ caretakerSessionUntil: '23:30' }), '到 23:30');
  assert.equal(describeSessionLimit({}), '不限制（全天）');
});

test('notification settings validate new caretaker session fields', () => {
  assert.deepEqual(validateNotificationSettings({ caretakerSessionLimitMinutes: 240, caretakerSessionUntil: '' }),
    { caretakerSessionLimitMinutes: 240, caretakerSessionUntil: '' });
  assert.deepEqual(validateNotificationSettings({ caretakerSessionUntil: '23:30' }), { caretakerSessionUntil: '23:30' });
  assert.throws(() => validateNotificationSettings({ caretakerSessionLimitMinutes: -1 }), /本次托管时长/);
  assert.throws(() => validateNotificationSettings({ caretakerSessionLimitMinutes: 2000 }), /本次托管时长/);
  assert.throws(() => validateNotificationSettings({ caretakerSessionUntil: '25:00' }), /托管到几点/);
});

test('server wires session limit into status,巡检, settings and default config', () => {
  const server = readFileSync('server.mjs', 'utf8');
  assert.match(server, /caretakerSessionLimitMinutes: 0/);
  assert.match(server, /caretakerSessionLimitEndsAt: Number\(config\.caretakerSessionLimitEndsAt \|\| 0\)/);
  assert.match(server, /applySessionLimitOnSettingsChange\(config, changes/);
  assert.match(server, /runCaretakerSessionLimit\(\);/);
  assert.match(server, /function runCaretakerSessionLimit\(\)/);
});

test('widget right-click menu groups start/time and reserve on/off with percent', () => {
  const widget = readFileSync('Quota Widget WPF.ps1', 'utf8');
  assert.match(widget, /立即开始托管（/);
  assert.match(widget, /托管时间：本次/);
  assert.match(widget, /托管到几点…/);
  assert.match(widget, /自定义小时数…/);
  assert.match(widget, /每天定时托管：/);
  assert.match(widget, /每天定时时段：/);
  assert.match(widget, /保留额度：/);
  assert.match(widget, /不保留额度/);
  assert.match(widget, /每工作日留 \$pct%/);
  assert.match(widget, /自定义百分比…/);
  assert.match(widget, /function Show-WidgetInput/);
  assert.match(widget, /Format-CaretakerRemaining/);
  assert.match(widget, /caretakerWeeklyReservePerWorkday/);
  // 8 个一级菜单项：立即开/关、托管时间、自动推进、额度切号、恢复续跑、等待恢复、主动切号、保留额度
  const menu = widget.slice(widget.indexOf("$script:CaretakerMenu=New-Object Windows.Controls.MenuItem"), widget.indexOf('$script:CaretakerMenu.Add_SubmenuOpened'));
  assert.equal((menu.match(/\$script:CaretakerMenu\.Items\.Add\(/g) || []).length, 8);
});

test('dashboard exposes the same session duration setting', () => {
  const dashboard = readFileSync('dashboard.html', 'utf8');
  assert.match(dashboard, /caretakerSessionLimitHours/);
  assert.match(dashboard, /caretakerSessionUntil/);
  assert.match(dashboard, /caretakerSessionLimitMinutes/);
});
