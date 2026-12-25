# Privacy Policy / 隐私政策

**Project / 项目：** Zhixu Ling（智序之灵）
**Effective date / 生效日期：** 2026-12-23

Zhixu Ling is a local-first, open-source Windows desktop application. The maintainer operates **no account system, no telemetry pipeline and no first-party backend** that collects your conversations or API keys.

智序之灵是本地优先的开源 Windows 桌面应用。维护者**不运营账号体系、不接入统计/遥测 SDK、也没有收集你的对话内容或 API Key 的自有后端**。

## Data stored on your device / 存储在本机的数据

- Conversations, session events, model preferences and application settings are stored under the per-user data directory (`%LOCALAPPDATA%\zhixu-ling`, or `ZHIXU_LING_ROOT` when overridden).
- API keys are read from environment variables or stored locally in `<data-dir>/credentials.env`, whose ACL is tightened to the current user, SYSTEM and Administrators. Keys are never sent to the project maintainer and are never exposed to the web renderer.
- Raw wire logs are **disabled by default**; if explicitly enabled, they are written locally with an 8 MB size cap and two rotated files.
- The desktop shell talks only to a local gateway bound to `127.0.0.1`; the WebView loads local content protected by a Content Security Policy with per-session nonce and a first-frame authentication token.

对话、会话事件、模型选择与设置保存在当前用户数据目录（`%LOCALAPPDATA%\zhixu-ling`，可用 `ZHIXU_LING_ROOT` 覆盖）。API Key 仅来自环境变量或保存在本机 `<data-dir>/credentials.env`（ACL 仅放行当前用户、SYSTEM 与 Administrators），不会发给项目维护者，也不会下发给前端页面。原始报文日志**默认关闭**；显式开启后也只在本机写入，单文件上限 8 MB、两段轮转。桌面壳只连接绑定 `127.0.0.1` 的本地网关，WebView 加载受 CSP nonce 与首帧令牌保护的本地页面。

## Data sent to third parties you configure / 发送给你所配置第三方的数据

To provide AI features, the content of your prompts and the resulting model traffic is sent **directly from your machine to the model provider you choose**, using your own API key:

为提供 AI 功能，你的提示词内容与模型流量会使用你自己的 API Key，**从本机直接发送给你选择的模型服务商**：

- DeepSeek：`api.deepseek.com`（含 Anthropic 兼容端点）
- MiniMax：`api.minimaxi.com`
- 智谱 GLM：`open.bigmodel.cn`
- 月之暗面 Kimi：`api.moonshot.cn`

The application also sends authenticated balance queries to the corresponding provider billing endpoints. When you use the optional location feature, place search/geocoding requests are proxied through the local gateway to AMap (高德, `restapi.amap.com`); the AMap key stays on the local gateway. Windows system location may be used to determine your coordinates.

应用还会向对应服务商的余额接口发起带鉴权的余额查询。使用可选的位置功能时，地点搜索/地理编码请求经本地网关代理到高德（`restapi.amap.com`），高德 Key 只保留在本地网关；坐标可能来自 Windows 系统定位。

These providers process data under their own privacy policies. The project maintainer does not receive, store or process this traffic.

上述服务商按各自隐私政策处理数据，项目维护者不接收、不存储、不处理这些流量。

## Update checks / 更新检查

The application performs a read-only check against the update manifest in this repository's default branch (`https://raw.githubusercontent.com/zhiqiluo15/zhixu-ling/main/updates.json`). GitHub may record the requesting IP address according to GitHub's own privacy practices. The request never follows redirects, and the application never downloads or installs an update automatically.

应用会对本仓库默认分支的更新清单（`https://raw.githubusercontent.com/zhiqiluo15/zhixu-ling/main/updates.json`）发起只读检查，GitHub 可能按其自身隐私实践记录请求方 IP。该请求不跟随重定向，应用也不会自动下载或安装更新。

## Data retention and deletion / 数据保留与删除

All application data remains on your device until you delete it. Uninstalling keeps user data by default; choosing “delete user data” in the uninstaller (or the `/PURGEDATA` silent flag) removes the local data directory.

所有应用数据始终留在你的设备上，直到你主动删除。卸载默认保留用户数据；在卸载器中选择「删除用户数据」（或静默参数 `/PURGEDATA`）会删除本地数据目录。

## Code signing / 代码签名

Windows release installers are distributed through the SignPath Foundation free open-source code-signing program. Once onboarding is complete, installers are signed with a certificate held in SignPath's hardware security module and the Windows publisher field shows **SignPath Foundation**. Earlier unsigned releases remain identifiable by their published SHA-256 checksums.

Windows 发布安装包通过 SignPath Foundation 免费开源代码签名计划分发。接入完成后，安装包使用 SignPath 硬件安全模块中的证书签名，Windows 发布者字段显示为 **SignPath Foundation**；更早的未签名版本可通过发布页公布的 SHA-256 校验值核验。

## Contact / 联系方式

Questions about this policy or data handling: open an issue at <https://github.com/zhiqiluo15/zhixu-ling/issues> or contact the maintainer via the email visible in the repository's commit history.

如对本政策或数据处理有疑问，可在 <https://github.com/zhiqiluo15/zhixu-ling/issues> 提 issue，或通过仓库提交记录中的邮箱联系维护者。
