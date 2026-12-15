// 配置文件防丢：判断"这份配置能不能用"以及"该用哪一份"。
//
// 背景（2026-12-11 / 12-13 两次意外断电）：旧版 saveConfig 用 fs.writeFile
// 直接覆盖 config.json，断电正好写在一半 -> 文件损坏 -> 下次启动 readJson
// 拿到空对象 -> 服务当成新电脑用默认模板重建并写回 -> 飞书 AppID / 密钥 /
// 绑定群被永久清空。账号库没丢，是因为它用了"临时文件 + 整体替换"的原子写
// 并且留了一份备份。这里把同样的保护带到 config。
//
// 纯函数，不碰文件系统，方便单测把验收标准锁死。

// 至少要有一个"核心字段"才像一份真实配置，避免把别的 JSON 误当配置。
const CORE_KEYS = [
  'port', 'feishuAppId', 'feishuWebhookUrl', 'caretakerEnabled',
  'quietHoursEnabled', 'accountBackend', 'resetCreditAutoRedeem',
];

export function isUsableConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length < 3) return false;
  return CORE_KEYS.some(key => key in value);
}

/**
 * 决定用哪份配置。
 * - 主文件可用 -> 用它（最常见）。
 * - 主文件读不出来/损坏，但备份可用 -> 用备份，并标记 restoredFromBackup，
 *   调用方要立即把备份写回主文件。
 * - 两份文件都不存在 -> 全新安装，用空对象（调用方合并默认配置）。
 * - 文件存在但两份都读不出来 -> emergency：绝不能拿空配置覆盖原文件，
 *   否则又会把还能人工修复的现场冲掉。
 */
export function decideConfigRecovery({
  primary, primaryReadOk = true, primaryExists = true,
  backup, backupReadOk = true, backupExists = false,
} = {}) {
  const primaryUsable = primaryExists && primaryReadOk && isUsableConfig(primary);
  if (primaryUsable) return { config: primary, source: 'primary', emergency: false, restoredFromBackup: false };

  const backupUsable = backupExists && backupReadOk && isUsableConfig(backup);
  if (backupUsable) return { config: backup, source: 'backup', emergency: false, restoredFromBackup: true };

  if (!primaryExists && !backupExists) {
    return { config: {}, source: 'fresh', emergency: false, restoredFromBackup: false };
  }
  return { config: {}, source: 'none', emergency: true, restoredFromBackup: false };
}
