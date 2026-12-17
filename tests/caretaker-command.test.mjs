import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCaretakerCommand, formatCaretakerCommandReply } from '../caretaker-command.mjs';

const OPEN = [
  '托管', '托管模式', '开始托管', '开启托管', '打开托管', '启用托管',
  '启动托管', '进入托管', '开托管', 'on 托管', '托管开启', '托管打开',
  '托管开', '开始托管模式', '开启托管模式', ' 托管 ', '托管：', '开始：托管',
];
const CLOSE = [
  '退出托管', '取消托管', '关闭托管', '关掉托管', '停止托管', '结束托管',
  '不要托管', '别托管', '不用托管', '不托管', '关托管', '停托管',
  '托管关闭', '托管退出', '托管取消', '退出托管模式', '不要托管模式', '取消：托管',
];
const STATUS = ['托管状态', '托管情况', '托管怎么样', '托管吗', '是否托管', 'caretaker status'];
// 正常句子不能误吃：带「托管」二字但整句不是命令
const NOT_COMMAND = [
  '帮我写一段托管的代码', '这个任务的托管逻辑怎么做', '托管方案再想想',
  '把托管这件事记录一下', '', '托管吗我觉得可以', '请开始托管然后告诉我结果',
];

test('all open phrasings map to enable', () => {
  for (const text of OPEN) {
    assert.deepEqual(parseCaretakerCommand(text), { action: 'enable' }, `open: ${text}`);
  }
});

test('all close phrasings map to disable', () => {
  for (const text of CLOSE) {
    assert.deepEqual(parseCaretakerCommand(text), { action: 'disable' }, `close: ${text}`);
  }
});

test('status phrasings map to status', () => {
  for (const text of STATUS) {
    assert.deepEqual(parseCaretakerCommand(text), { action: 'status' }, `status: ${text}`);
  }
});

test('normal sentences containing caretaker words are not eaten', () => {
  for (const text of NOT_COMMAND) {
    assert.equal(parseCaretakerCommand(text), null, `should not match: ${text}`);
  }
});

test('reply text reflects active state and current account', () => {
  const opening = formatCaretakerCommandReply('enable', { active: false, accountName: '品牌组', quotaText: '剩 78%' });
  assert.match(opening, /已开启托管/);
  assert.match(opening, /品牌组/);
  assert.match(opening, /自动切到还有额度的号/);

  const already = formatCaretakerCommandReply('enable', { active: true });
  assert.match(already, /已经在托管中了/);

  const closing = formatCaretakerCommandReply('disable', { active: true });
  assert.match(closing, /已退出托管/);

  const status = formatCaretakerCommandReply('status', { active: false });
  assert.match(status, /关闭/);
});
