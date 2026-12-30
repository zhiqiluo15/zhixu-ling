# 智序之灵（zhixu-ling）

一个自用的本地桌面外壳 + 网关，把上游智序（`@zhixu/harness`，通过 ACP 通信）包装成好用的桌面聊天客户端：多会话、流式转录、审批弹窗、权限档位、状态栏（上下文/缓存/速度/余额/今日与本次对话耗费）、本地知识库、主题与数据安全边界。

> **状态：主干版本 `1.1.0`（2026-12-29 候选收口，Windows；未签名）；最新公开 Release 仍以 [Releases](https://github.com/zhiqiluo15/zhixu-ling/releases) 页面为准（当前公开基线为 `v1.0.0`）。**——`v1.0.0` 是首个公开基线版本；`1.1.0` 候选在同一 v1 架构内追加性能、恢复、知识体检、本机热更新/网关重启与发布验收改进。此前开发期的全部能力（含位置与地图、自判开关、影子策略、智者）合并在本仓库完整源码中；其中四个能力标注为**实验特性**，行为可能调整，见下文「实验特性」。已知限制见 [docs/已知限制.md](docs/已知限制.md)。

## 镜像

- 主仓（Issues / PR / Releases）：https://github.com/zhiqiluo15/zhixu-ling
- Gitee 只读镜像：https://gitee.com/lxhxtop/zhixu-ling （Issue/PR/Release 请到 GitHub）

## 界面速览

> 以下均为演示环境录制（合成 demo 工作区与示例数据，无真实隐私内容）；截图拍摄于 v1.0.0 基线前的开发版，v1.0.0 另含侧栏「智者」标签与对话右侧的消息点轨道，未出现在旧截图中。

![操作走查：列出工作区文件、读取并讲解 hello.js，要求写入工作区外文件时触发审批，允许一次后写入成功](docs/screenshots/demo-walkthrough.gif)

<p align="center">
  <img src="docs/screenshots/demo-conversation.png" width="49.5%" alt="暖色主题主界面：会话侧栏、流式回复、审批结果与右侧状态轨">
  <img src="docs/screenshots/demo-theme-cool.png" width="49.5%" alt="冷色主题主界面：同一对话的蓝色主题">
</p>

![审批弹窗：展示工具名、模型给出的理由与完整工具入参，倒计时结束未操作自动拒绝，可选择拒绝或允许一次](docs/screenshots/demo-approval.png)

<p align="center">
  <img src="docs/screenshots/demo-status-rail.png" width="320" alt="右侧状态栏特写：模型与推理强度选择、上下文占用、缓存命中率、生成速度、账户余额与今日/本次对话耗费">
</p>

## 快速开始

### 方式 A：安装包（推荐）

从 [Releases 最新版](https://github.com/zhiqiluo15/zhixu-ling/releases/latest) 下载安装包（文件名为 `zhixu-ling-v<版本>-setup.exe`；当前版本 `1.2.0`，正式 Release 资产与历史版本见 [全部 Release](https://github.com/zhiqiluo15/zhixu-ling/releases)）。包内自带 Node 24 与智序运行时，不需要预装 Node，也不需要 `git clone`。

- **未签名**：安装包未做代码签名，Windows SmartScreen 会提示「未知发布者」。请先核对 Release 页给出的 `.sha256.txt` 校验值，再选择「更多信息 → 仍要运行」：
  ```powershell
  Get-FileHash .\zhixu-ling-v<版本>-setup.exe -Algorithm SHA256
  ```
  与 Release 页给出的 SHA-256（同名 `.sha256.txt`）比较一致后再运行。
- 安装为 NSIS per-user，无需管理员权限，默认装到 `%LOCALAPPDATA%\Programs\zhixu-ling`，创建桌面与开始菜单快捷方式。
- 升级前会把安装目录里被本地修改或新增的核心文件备份到用户数据目录的 `install-backups/`，再替换官方文件；配置、会话、凭据默认保留。
- 卸载默认保留用户数据；只有显式加 `/PURGEDATA` 才删除用户数据目录。
- 静默安装：`setup.exe /S /D=<安装目录>`（`/D=` 必须是最后一个参数且不加引号）。

### 方式 B：clone 后一条命令

```powershell
git clone https://github.com/zhiqiluo15/zhixu-ling.git zhixu-ling
cd zhixu-ling
npm run setup     # 检查 Node → 校验并解压 vendor 里的智序运行时 → 重建目录链接 → 安装依赖 → 生成 config.json
npm start         # 只起网关，浏览器打开 http://127.0.0.1:8787/
```

`npm run setup` 做的事：

1. 检查 Node 版本（`^24.22.3 || >=26.13.1`）。
2. 校验 `vendor/zhixu-runtime-271487bb.tar.gz` 的 SHA-256（与同名 `.sha256.txt` 比对），解压到 `.runtime/zhixu/`。
3. 运行 runtime 自带的 `ensure-links.mjs`，重建 pnpm 目录 junction（无需管理员权限）。
4. 校验配置指向的智序入口确实是一个 `@zhixu/*` 包。
5. `npm install`（运行时依赖：`ws`、`msedge-tts`（对话朗读）、`sherpa-onnx-node`（本地语音识别；语音模型权重需另行下载））。
6. 由 `config.example.json` 生成 `%LOCALAPPDATA%\zhixu-ling\config.json`（可用 `ZHIXU_LING_ROOT` 指向其他目录）；`dsh.bin` 写相对路径、按程序根解析，仓库移动后无需改配置。

`npm run setup:check` 是只读检查，不改任何东西。已存在的 `config.json` 不会被覆盖。

> Windows PowerShell 默认执行策略会拦截 `npm.ps1`（报「禁止运行脚本」）。遇到时改用 `npm.cmd`（例如 `npm.cmd start`），或按 [docs/OPERATIONS.md](docs/OPERATIONS.md) 的说明处理。

### 桌面壳（需要 Rust）

```powershell
npm run desktop:build
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/start-zhixu-ling.ps1
```

## 环境要求

- Windows 10/11（目录选择器、ACL、标题栏主题、WebView2 与桌面壳均为 Windows 实现；需要 WebView2 Runtime，Windows 11 通常已自带）。其他系统未验证；网关可脱离桌面壳单独启动。
- **安装包**：无需预装 Node.js 或智序。
- **从源码运行**：Node.js `^24.22.3 || >=26.13.1`（网关与测试直接用 TypeScript + `node:test` 运行）；智序运行时由 `vendor/` 提供，`npm run setup` 负责解压与链接重建。
- DeepSeek API Key（`DEEPSEEK_API_KEY`）。
- 仅构建桌面壳时需要：Rust 工具链 + Tauri 2 系统依赖。
- 可选的本机模型服务（Ollama）：知识库向量检索、知识库本机生成与智者都需要它；缺失时知识库自动降级为纯关键词检索，智者与本机生成不可用。模型权重需自行 `ollama pull`，不随仓库或安装包分发。
- 语音功能（v1.2.0 起）：语音输入是**本地离线识别**，需要把 SenseVoice int8 模型（`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17`，约 239 MB，需 `model.int8.onnx` 与 `tokens.txt`）放到 `speechModelDir`（默认 `<配置目录>/models/asr/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17`），模型权重不随安装包分发；对话朗读用 Edge 在线神经语音（需联网），自动朗读默认关。

## 特性

- **本地网关 + 单文件前端 + Tauri 桌面壳**：网关只监听 `127.0.0.1`，WebView2 窗口加载本地页面；模型推理由本机启动的智序 `--profile acp` 子进程完成。
- **会话与转录**：每会话一个上游智序进程，壳侧把事件落到 `data/sessions/<id>/events.jsonl`；断线/重启可回放，上游恢复失败时用确定性摘要冷启动；长会话由上游自动压缩上下文，压缩完成/失败会在 transcript 里提示（完整对话记录仍保留在壳侧 transcript 中）。支持会话智能标题与重命名、会话全文搜索、Markdown 导出（导出目录可配置）与消息点轨道。
- **审批与权限**：审批 fail-closed（超时/取消/断连/未知工具一律拒绝）；权限档位 `read-only / workspace-write / danger-full-access`，默认 **`workspace-write`**；旧会话恢复时由智序把权限同步到当前档位（智灵不读写上游会话日志）。审批请求与结果、权限档位切换、上游护栏拦截都会写入审计日志。
- **工作区文件**：当前会话工作区的懒加载文件树，支持只读预览与受控写入（新建、重命名、删除、文本编辑），全部限定在工作区内。
- **本地知识库**：会话与只读笔记 vault 双源；FTS5 trigram 关键词路 + 本机 Ollama 向量路两路召回，RRF 融合；答案带 `[n]` 出处，接地不足时不调模型；支持把会话沉淀为结构化笔记（双哈希幂等，用户改过不覆盖）。
- **状态与计费**：右侧栏显示上下文占用、提示缓存命中（单步 + 本模型会话加权累计）、生成速度、已配置厂商（DeepSeek / MiniMax / GLM / Kimi / 腾讯）的账户余额（腾讯 TokenHub 暂无公开余额接口，只标注去控制台查看），以及按官方价格页估算的今日耗费和本次对话耗费（价格表内置 `pricing.json`，见 `src/usage.ts`；耗费为**本应用内调用**的本地估算，实际以厂商账单为准）。
- **语音输入与朗读（v1.2.0）**：输入框旁麦克风按钮录音（16 kHz 单声道）→ 网关本地 SenseVoice int8 离线转写（模型放本机目录，不随包，音频只在内存不落盘）→ 文本写入草稿不自动发送；助手回复气泡可一键朗读/停止（Edge 神经语音，云健/云希可选，回复按句分段播放），设置里可开「自动朗读回复」（默认关）。
- **数据保护**：凭据独立存 `data/credentials.env` 并用 `icacls` 收紧；网关启动时收紧 `data/` ACL（当前用户 / SYSTEM / Administrators）；明文线缆日志 `raw.jsonl` 默认关闭；页面 CSP nonce、回环首帧令牌鉴权、支持令牌轮换。
- **界面**：暖/冷主题（原生标题栏与桌面快捷方式图标同步）、左侧标签切换、工具调用/思考折叠与耗时、Markdown 表格与代码块、运行中等待指示与已用秒数。

### 实验特性

以下四个能力随 v1.0.0 一并公开，但行为可能调整，不建议在生产流程里依赖：

| 特性 | 开关 | 说明 |
|---|---|---|
| 位置与地图 | `location` / `locationContext`，默认 `false` | 位置页、系统定位、高德逆地理与静态地图；需自备高德 Web 服务 Key（`AMAP_WEB_KEY`） |
| 自判开关 | `selfJudge`，默认 `false` | 向宿主提示词追加「是否需要放宽」的可变槽；未做 A/B 验证，效果不保证 |
| 影子策略 | 无配置开关，随特性自动加载 | 只读观察层：只在数据目录写 `policy-shadow.json` / `policy-shadow.jsonl` 统计，不参与任何审批裁决；存在误报与漏报 |
| 智者 | 前端开关 | 用本机小模型把模糊想法聊清楚，整理成最终提示词后再交给主会话；需本机 Ollama 已拉取模型。`sageModel` 可选，不填沿用 `knowledgeLocalModel` |

## 配置与数据

- 模板：[config.example.json](config.example.json)；运行时生成到 `%LOCALAPPDATA%\zhixu-ling\config.json`（`ZHIXU_LING_ROOT` 可覆盖根目录，`--config` / `ZHIXU_LING_CONFIG` 可指定单个配置文件）。
- 数据目录默认 `%LOCALAPPDATA%\zhixu-ling\data`，包含会话转录、上游隔离目录、用量账本、知识库索引、审计日志、WebView2 数据与 token；备份/迁移与目录说明见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。
- 凭据优先级：设置里保存的 `data/credentials.env` > 进程环境变量 `DEEPSEEK_API_KEY` > 仓库上级 `.env`（仅开发回退）。在「更换 API Key」专用页保存新 Key 会立即优先于系统环境变量生效；可随时「清除本机保存的 Key」回退到环境变量。界面不展示 Base URL；如需自定义端点（须兼容 Anthropic Messages，智序默认 `https://api.deepseek.com/anthropic`），可在 `credentials.env` 或环境变量里设 `DEEPSEEK_BASE_URL`。
- 常用配置：`permissionMode`、`rawLog`（`off | errors | full`）、`identity`（默认 `true`）、`knowledgeEmbeddings`（向量检索，默认启用，Ollama 缺失自动降级）、`knowledgeLocalGeneration`（默认 `false`）、`knowledgeAutoDistill`（默认 `false`）、`speechModelDir`（本地语音识别模型目录）、`ttsVoice`（云健/云希）、`ttsAutoRead`（自动朗读，默认 `false`）、`updates`（只读更新检查）、`pricingPath`（价格表路径）、`approvalTimeoutMs`、`idleTimeoutMs`、`dsh.bin`/`dsh.version`（可用 `DSH_BIN`/`DSH_VERSION` 覆盖）。设置弹窗可手动「检查更新」，只提示新版本，不会自动下载或执行安装包。
- 计费价格表：[pricing.json](pricing.json)（元/百万 tokens）按模型配置带 `effectiveFrom` 生效日期的价格条目，以及峰谷工作日/时段/节假日/调休；改价时追加新条目并更新 `note`，历史调用按各自时间对应的价格计算。程序根 `pricing.json` 是官方核心文件，已纳入 `install-manifest.json`，升级会按官方版本更新；**用户自定义价格表请放到用户数据目录并在 `config.json` 用 `pricingPath` 指向它**，升级不会覆盖。
- 安装清单：程序根目录的 `install-manifest.json` 记录核心运行/安装文件的 SHA-256；网关启动时比对并在 `/health` 暴露 `installIntegrity`（`ok`/`modified`/`unverified`/`invalid`），用于识别本地 DIY 修改、避免静默覆盖；`node scripts/install-manifest.mjs build|check <程序根>` 可手动生成/检查。
- 内置身份：由应用自有的宿主槽位合同 `data/host-prompt.json`（经 `ZHIXU_HOST_PROMPT_FILE` 交给智序装配进系统提示）提供，**不创建、不合并、不改写任何 `AGENTS.md`**——用户全局与工作区 `AGENTS.md` 完全归用户空间。`config.json` 设 `"identity": false` 可关闭内置身份；用户可在 `data/user.patch.yml` 放自己的智序 overlay（存在时作为 `--patch` 传给上游）。

首次使用未配置 API Key 时，启动后会自动进入专门的「配置 API Key」页，填入并保存后直接进入主界面。新建会话时填写一个绝对路径作为工作区（上游沙箱以会话进程 cwd 为工作区边界）。

> 默认权限 `workspace-write` 只允许写工作区，越界写/提权会弹审批。除非清楚风险，不要切到 `danger-full-access`（会关闭沙箱且不再弹审批）。

## 开发与测试

```powershell
npm run typecheck
npm test              # 按目录发现 test/ 与 test/features/，不调用真实模型；需 Node 24
npm run test:web      # 仅前端 jsdom 冒烟（真实网关 + 假 ACP + 回环 WebSocket）
npm run smoke:paths   # 真实智序 9 步冒烟（会消耗 API token，需要 Key）
npm run package -- --stage <发布目录> --out <setup.exe>   # NSIS 打包（需要 NSIS 3.x）
```

架构与模块地图见 [docs/MAP.md](docs/MAP.md)，设计取舍见 [docs/DECISIONS.md](docs/DECISIONS.md)，启停/升级/备份/排错见 [docs/OPERATIONS.md](docs/OPERATIONS.md)，已知限制与推迟项见 [docs/已知限制.md](docs/已知限制.md)，自定义/DIY 与升级支持边界见 [docs/CUSTOMIZATION.md](docs/CUSTOMIZATION.md)。

仓库里的 `zhixu/` 是智序自有层源码，`vendor/` 是与之对应的预构建运行时（基线提交 `271487bb`；源码取自 `2f8b49b2`，两者运行时源码一致，仅差一个测试文件）。改了 `zhixu/` 需要自己用 pnpm 构建并替换 `vendor/` 里的运行时，详见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。智序 built on DeepSeek Harness 0.3.0-rc.3（MIT，冻结快照 `181d6850`）；自有层、对底座的 20 条补丁、许可与商标边界见 [NOTICE.md](NOTICE.md)。

仓库根的 [updates.json](updates.json) 是应用检查更新时读的清单。`src/update-check.ts` 用 `redirect: 'error'` 不跟随重定向，所以默认配置指向默认分支的 raw 直链而不是 Release 下载地址；定版时同步更新它的 `version` 与 `releasePage`。

## 安全与隐私说明

- 网关只绑定回环地址；页面内含访问令牌，本机同用户的任意进程仍可读取 `data/token` 或页面源码——这是本地回环方案的固有边界，可通过设置里的「轮换访问令牌」缩短窗口。
- 会话转录与上游会话日志是明文（同用户可读）；`raw.jsonl` 默认关闭，调试开启后请记得改回 `off` 并清理。Windows 下网关启动会把 `data/` ACL 收紧到当前用户 / SYSTEM / Administrators。
- API Key 不会返回给前端明文，也不会打到日志；余额查询只把 Key 发往其配置的厂商端点。
- 模型权重、地图服务 Key 与厂商 Key 都不随仓库或安装包分发，需要自行准备。
- 随包与随仓的第三方组件保留各自 LICENSE/版权声明：智序及其 npm 依赖见 `vendor/` 解压后的 `zhixu/LICENSE`、`LICENSE.zhixu`、`THIRD_PARTY_NOTICES.md`、`LICENSE-ATTRIBUTION.json` 与 `THIRD_PARTY_LICENSES/`；本项目自身以 MIT 许可发布（见 [LICENSE](LICENSE)）。各组件与依赖的许可分布及注意事项见 [docs/第三方许可汇总.md](docs/第三方许可汇总.md)。隐私说明见 [PRIVACY.md](PRIVACY.md)。

## 许可

[MIT](LICENSE)。构成、归属、第三方与商标声明见 [NOTICE.md](NOTICE.md)。
