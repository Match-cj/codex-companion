# Codex Companion 项目简报

## 是什么
Windows 常驻服务（端口 17841），给 Codex 会话做额度浮窗、飞书通知转发、任务自动重试与交叉验收。

## 用户定的硬规矩
- 额度展示只做信息层，不做决策层：不判断浪不浪费、不建议动作、不变色、不轮播、不新增提醒。
- 上下文水位只认 `last_token_usage`（本轮），累计的 `total_token_usage` 不能拿来比窗口大小。
- 计划任务/启动链必须 `conhost.exe --headless powershell.exe`，不能直连 PowerShell（会闪黑窗）。
- 重启服务唯一正规路：`Start-ScheduledTask -TaskName 'Codex Companion'`，不能从 AI 会话直接拉起。
- 每次改代码升 patch 版本号，server.mjs / package.json / 浮窗脚本三处同步。
- 修 bug 先定位根因、一次收口，禁连发候选包、禁半成品给用户试。

## 运行与部署
- 源码 `D:\Downloads\cj\codex tools\CodexCompanion`，安装版 `%LOCALAPPDATA%\Programs\CodexCompanion`（自带 Node 24，用户无需装 Node）。
- 改完源码跑 `Deploy to Installed.cmd` 同步，再用计划任务重启。部署脚本末尾 reg.exe 常被沙箱拦，只影响版本号显示，文件已同步即可。
- 本机 Codex 是 0.153.4；ChatGPT 登录与额度账号不能动，验收用的 DeepSeek key 与它完全分开。

## 后续计划（为什么有些功能现在就做）
- 并行交叉验收：用户原话同时给 Codex 和 DeepSeek，开工前独立理解、完工后只按证据验收。简报就是为了让验收员知道"这个功能现在做是因为后面要用"。
- 验收员不许有跨任务记忆，否则会被旧结论带偏、退化成回声；固定的项目简报是唯一长期背景。
- 小红书发布物料的测试数后续要同步（当前图片与文案还是 262，实际已 281），发布前再处理。

## 已知约束
- 5 小时额度是固定窗口，预热不能重置也不能加速重置；窗口计时中预热只会白耗额度。
- 免打扰默认开启且有旧配置迁移；静默通知照常写历史，标"免打扰暂存"。
- 飞书富文本 post 消息没有顶层 text，需专门解析。
