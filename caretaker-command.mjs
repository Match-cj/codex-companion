// 手机（飞书）托管开关指令解析（2026-12-17 v1.0.101）
// 用户在手机上直接发短句就能开/关托管，兼容多种口语说法。
// 只认短句、整句匹配，避免把正常任务句子里带「托管」两个字的话误当成指令吃掉。

const CARE = '托管(?:模式)?';

export function parseCaretakerCommand(text) {
  const command = String(text || '').trim().replace(/[：:]/g, ' ').replace(/\s+/g, ' ');
  if (!command) return null;
  // 去掉空格后超过 20 字一律不当指令（整句匹配本就很严，这只是兜底防长句）
  if (command.replace(/\s/g, '').length > 20) return null;

  // 查状态：必须有明确后缀，光说「托管」是开启，不是查询
  const status = new RegExp(`^(?:${CARE}\\s*(?:状态|情况|怎么样|status|吗)|是否${CARE}|caretaker\\s*status)$`, 'i');
  if (status.test(command)) return { action: 'status' };

  // 关闭：退出/取消/关闭 等词在前或在后都认
  const disable = new RegExp(
    `^(?:(?:退出|取消|关闭|关掉|停止|停掉|结束|不要|别|不用|不|关|停)\\s*${CARE}|${CARE}\\s*(?:关闭|关掉|退出|取消|停止|结束|off))$`,
    'i',
  );
  if (disable.test(command)) return { action: 'disable' };

  // 开启：开始/开启/打开 等在前或在后；光说「托管 / 托管模式」也算开启
  const enable = new RegExp(
    `^(?:(?:开始|开启|打开|启用|启动|进入|开|on)\\s*${CARE}|${CARE}\\s*(?:开启|打开|开始|启动|on|开)?)$`,
    'i',
  );
  if (enable.test(command)) return { action: 'enable' };

  return null;
}

export function formatCaretakerCommandReply(action, { active = false, accountName = '', quotaText = '' } = {}) {
  const accountLine = accountName ? `\n当前账号：${accountName}（${quotaText || '额度未知'}）` : '';
  if (action === 'enable') {
    if (active) return '🟣 已经在托管中了（手动开启，全天生效）。不用重复开，直接发任务就行。';
    return `🟣 已开启托管（立即生效，全天）。${accountLine}\n任务完成会自动推进下一句；这个号 5 小时额度见底时，会自动切到还有额度的号接着干。我正在核对各账号额度，有可切的会马上切好。`;
  }
  if (action === 'disable') {
    return active
      ? '⚪ 已退出托管。现在不会再自动推进、不会切号，也不会动你桌面上的 Codex。'
      : '⚪ 当前本来就没在托管，不用退。';
  }
  return `托管状态：${active ? '开启中（手动，全天生效）' : '关闭'}${accountLine}`;
}
