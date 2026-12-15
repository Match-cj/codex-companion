import test from 'node:test';
import assert from 'node:assert/strict';
import { isUsableConfig, decideConfigRecovery } from '../config-recovery.mjs';

// 验收标准（针对 2026-12-11 / 12-13 断电把飞书配置冲空的真实事故）：
// 1) 主配置可读 -> 用它；
// 2) 主配置损坏但备份好 -> 用备份，并标记需要写回主文件（飞书字段得以保住）；
// 3) 全新安装（两份都不存在）-> 用空对象合并默认配置；
// 4) 文件在但两份都读不出来 -> emergency，调用方绝不写盘覆盖；
// 5) 读失败留下的空对象 {} 绝不能被当成"有效配置"。

const goodConfig = {
  port: 17841,
  feishuAppId: 'cli_test_app',
  feishuAppSecretProtected: 'encrypted-blob',
  feishuBoundChatId: 'oc_test_chat',
  caretakerEnabled: true,
};

test('isUsableConfig：真实配置为真', () => {
  assert.equal(isUsableConfig(goodConfig), true);
  assert.equal(isUsableConfig({ port: 17841, quietHoursEnabled: true, accountBackend: 'native' }), true);
});

test('isUsableConfig：损坏/空对象/非对象一律为假', () => {
  assert.equal(isUsableConfig({}), false);
  assert.equal(isUsableConfig(null), false);
  assert.equal(isUsableConfig([]), false);
  assert.equal(isUsableConfig('broken'), false);
  assert.equal(isUsableConfig({ randomKey: 1, anotherKey: 2 }), false);
  // 断电写坏后 readJson 返回 {}，即使有个别字段也不能误判
  assert.equal(isUsableConfig({ foo: 'bar' }), false);
  assert.equal(isUsableConfig({ feishuAppId: '' }), false); // 只有空飞书字段，没其它核心字段
});

test('主配置可用 -> 直接用主配置，不进恢复分支', () => {
  const d = decideConfigRecovery({
    primary: goodConfig, primaryReadOk: true, primaryExists: true,
    backup: { port: 1 }, backupReadOk: true, backupExists: true,
  });
  assert.equal(d.source, 'primary');
  assert.equal(d.emergency, false);
  assert.equal(d.restoredFromBackup, false);
  assert.equal(d.config, goodConfig);
});

test('主配置损坏（读失败空对象）+ 备份完好 -> 用备份并要求写回', () => {
  const d = decideConfigRecovery({
    primary: {}, primaryReadOk: false, primaryExists: true,
    backup: goodConfig, backupReadOk: true, backupExists: true,
  });
  assert.equal(d.source, 'backup');
  assert.equal(d.emergency, false);
  assert.equal(d.restoredFromBackup, true);
  assert.equal(d.config, goodConfig);
  assert.equal(d.config.feishuAppId, 'cli_test_app'); // 飞书凭据保住
});

test('主配置物理不存在但备份在 -> 也用备份恢复', () => {
  const d = decideConfigRecovery({
    primary: {}, primaryReadOk: false, primaryExists: false,
    backup: goodConfig, backupReadOk: true, backupExists: true,
  });
  assert.equal(d.source, 'backup');
  assert.equal(d.restoredFromBackup, true);
});

test('全新安装：两份都不存在 -> 空对象，非紧急', () => {
  const d = decideConfigRecovery({
    primary: {}, primaryReadOk: false, primaryExists: false,
    backup: {}, backupReadOk: true, backupExists: false,
  });
  assert.equal(d.source, 'fresh');
  assert.equal(d.emergency, false);
  assert.deepEqual(d.config, {});
});

test('两份都读不出来但文件存在 -> emergency，调用方绝不写盘', () => {
  const d = decideConfigRecovery({
    primary: {}, primaryReadOk: false, primaryExists: true,
    backup: {}, backupReadOk: false, backupExists: true,
  });
  assert.equal(d.source, 'none');
  assert.equal(d.emergency, true);
  assert.equal(d.restoredFromBackup, false);
  assert.deepEqual(d.config, {});
});

test('主文件存在但损坏、备份也没有 -> emergency（不能用空模板盖掉损坏现场）', () => {
  const d = decideConfigRecovery({
    primary: {}, primaryReadOk: false, primaryExists: true,
    backup: {}, backupReadOk: true, backupExists: false,
  });
  assert.equal(d.emergency, true);
});
