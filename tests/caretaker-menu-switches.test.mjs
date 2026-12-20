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

// ---------- 右键托管子菜单三项 ----------

test('widget caretaker submenu has three switches wired to the right keys', () => {
  assert.match(widget, /\$script:CaretakerMenu\.Header='托管'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerNightPilotEnabled'/);
  assert.match(widget, /Set-CaretakerSwitch 'caretakerQuotaResumeEnabled'/);
});

test('widget reads all three switch states from status config', () => {
  assert.match(widget, /Properties\['caretakerEnabled'\]/);
  assert.match(widget, /Properties\['caretakerNightPilotEnabled'\]/);
  assert.match(widget, /Properties\['caretakerQuotaResumeEnabled'\]/);
});

test('widget keeps UTF-8 BOM', () => {
  const bytes = readFileSync(path.join(root, 'Quota Widget WPF.ps1'));
  assert.equal(bytes[0], 0xef);
  assert.equal(bytes[1], 0xbb);
  assert.equal(bytes[2], 0xbf);
});
