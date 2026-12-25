# 智序之灵 历史决策归档（DECISIONS-ARCHIVE）

> 这里存放已被取代/退役决策的**全文**，仅供追溯“当时为什么这么做”；现行决策、状态总览与新增决策写入 [DECISIONS.md](DECISIONS.md)。
> 主文件为每条已退役决策保留同编号短存根并链接到本文件；最后整理：2026-12-25（D6/D8/D9/D24/D26 迁入，均因 D29 退役 DSH 回退）。

---

<a id="d6"></a>

## D6 固定 DSH 版本 + 隔离 DSH_HOME + 显式 WebView2 数据目录

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代；现行文件见 [DECISIONS.md](DECISIONS.md)）

- **背景**：智序之灵依赖 DSH 的 ACP 行为、私有会话日志与 `~/.dsh/profiles/acp` 模板；低完整性启动环境下系统目录和默认 WebView2 目录会失败。
- **决定**：`dsh.version` 在启动上游前严格比对安装的 `package.json` 版本，不匹配拒绝启动；`DSH_BIN`/`DSH_VERSION` 可覆盖路径但不放宽校验；`config.json` 设 `dshHome: data/dsh-home`，网关启动时从 `~/.dsh/profiles/acp` 复制模板，干净机器没有 `~/.dsh` 时改由固定版本 DSH `--profile acp --dump-config` 自行生成内置 profile 模板；WebView2 `data_directory` 显式设为 `data/webview2`；`TEMP/TMP/TMPDIR` 指到 `data/upstream-tmp`。
- **代价**：每次升级 DSH 是一次显式迁移任务（重跑真实冒烟、可能改 `dsh-session-log.ts`/fixtures）；`data/dsh-home` 会保存上游会话日志（需随数据一起保护/备份）。
- **证据**：`src/acp-client.ts`（`verifyDshPin`）、`src/config.ts`（`prepareDshHome`/`buildUpstreamEnv`）、`desktop/src-tauri/src/main.rs`；[OPERATIONS.md](OPERATIONS.md) 升级流程。

---

<a id="d8"></a>

## D8 部署级权限模式 + 恢复前向旧会话日志追加 knob 事件（fail-closed）

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代；现行文件见 [DECISIONS.md](DECISIONS.md)）

- **背景**：DSH 把权限预设钉在每个会话创建时的日志里，改 `DSH_PERMISSION_MODE` 只影响新会话。旧会话恢复仍沿用旧权限，尤其降级收紧（如 danger-full-access → workspace-write/read-only）时是安全风险。
- **备选**：只影响新会话并提示用户建新会话（割裂）；改 DSH 源码（不现实）；跑 ACP 命令改旧会话（无此接口）。
- **决定**：在 `startUpstream` 恢复旧会话前解码其 `session.v4.jsonl.zstd`，读取最后一条预设/沙箱/审批事件与最大 seq；不一致就追加与 DSH 同形状的三条事件（`permission/preset`、`sandbox/mode`、`approval/policy`）；一致则不写（幂等）。失败分类返回；**除 `log_missing` 外，只要无法确认旧权限不宽于当前配置（旧权限未知或更宽松），就不 resume，直接冷启动新会话并写 `permission_sync_failed` note**；旧权限不宽于目标时允许 resume 并提示可能沿用旧权限。`permission.set` 先持久化 config，再回收空闲上游；有运行中会话时拒绝切换。
- **代价**：直接改写 DSH 未文档化的私有日志；DSH 格式变化时同步会失败并走冷启动兜底，需要跟随升级维护；冷启动会丢失上游上下文（由摘要补偿）。
- **证据**：`src/dsh-session-permission.ts`、`src/session-manager.ts`（`startUpstream`/`SYNC_FAILURE_TEXT`/`PERMISSION_RANK`）、`test/dsh-session-permission.test.ts`、`test/dsh-session-log.test.ts`、`test/gateway.test.ts` 两个权限同步用例、`scripts/smoke-real-paths.mjs` 步骤 9；[已知限制.md](已知限制.md) #9。

---

<a id="d9"></a>

## D9 未文档化 DSH 日志格式集中到 `dsh-session-log.ts`，失败不静默

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代；现行文件见 [DECISIONS.md](DECISIONS.md)）

- **背景**：telemetry 与权限同步都依赖 DSH 私有 zstd 会话日志；最初格式知识分散在两个模块，且日志缺失/版本变化/目录变化会静默失效。
- **决定**：新建 `src/dsh-session-log.ts` 作为容器格式唯一所有者（定位、帧扫描、解压/解码、版本识别、按 DSH 形状追加）；`telemetry.ts` 只保留用量/速度领域算法，`dsh-session-permission.ts` 只保留要追加哪三条事件的语义；日志搜索同时匹配 `<id>` 与 `session-<id>` 目录，发现 `session.vN`（N≠4）返回 `version_unknown`；telemetry 每种错误每会话通过 `note(telemetry_unavailable)` 报一次；权限同步失败通过 `permission_sync_failed` 上报。真实 fixtures 只读回放测试（`test/dsh-session-log.test.ts`）直接跑 9 份真实 v4 日志。
- **代价**：仍依赖未文档化格式；DSH 升级必须作为独立任务重跑真实日志回放与 `smoke-real-paths.mjs`。
- **证据**：`src/dsh-session-log.ts`、`src/telemetry.ts`、`src/dsh-session-permission.ts`、`test/dsh-session-log.test.ts`、`fixtures/dsh-home/`；[已知限制.md](已知限制.md) #4/#9。

---

<a id="d24"></a>

## D24 智序显式扩展（M3）：双 flavor 兼容，智序上游不再读/改会话日志

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代；现行文件见 [DECISIONS.md](DECISIONS.md)）

- **背景**：智灵原先把遥测（用量/缓存/速度/压缩）与旧会话权限同步建在 DSH 未文档化的 zstd 会话日志上（D8/D9）。自有上游智序（内部仓库，未公开）从 M3 起可以在 ACP 层提供显式接口，把这些 hack 从智序路径移除，同时仍需支持回退到 DSH 0.3.0-rc.3。
- **备选**：A. 只支持智序、删掉 DSH 回退与日志代码；B. 双 flavor：按上游包名/握手选择显式扩展或旧日志路径。
- **决定**：选 B。智序 ACP 开启 `zhixuExt`：`initialize` 返回 `_meta.zhixu = { protocol: 1, features: ['telemetry.usage','telemetry.compaction','permission.sync'] }`；每个已提交会话事件转发为扩展通知 `_zhixu/session_event`（`usage` / `compaction` / `compaction_error` / `permission_state`）；`session/resume` 时按 `DSH_PERMISSION_MODE` 用 `permissionPresets.set` 同步旧会话档位。智灵 `detectHarnessFlavor(bin)` 依上游 package.json 名（`@zhixu/*`）判断：智序上游跳过日志 tail 与日志改写权限同步，改处理 `_zhixu/session_event`；DSH 上游继续走原有 `TelemetryTail` + `syncUpstreamSessionPermission` + fail-closed 冷启动。`permission_state` 当前仅记录在 raw 日志，不新增 UI 事件。
- **代价与边界**：两套路径并存期间日志 hack 代码（`dsh-session-log.ts`/`telemetry.ts`/`dsh-session-permission.ts`）保留给 DSH 回退；新增 ACP 扩展字段需智灵与智序同步维护协议版本；`initialize._meta` 为 ACP 标准扩展位，未知客户端会忽略。
- **证据**：智序侧 `zhixu-ext` 实现位于其 ACP 包内（源码与测试各一处）；智灵侧 `src/features/zhixu/ext.ts`、`src/session-manager.ts`、`src/acp-client.ts`、`test/features/zhixu-ext.test.ts`；`scripts/smoke-real-paths.mjs`（智序与 DSH 两端 9 步各跑一遍，含 telemetry 与权限同步断言；全量 146 条）。

---

<a id="d26"></a>

## D26 首启引导页选厂商 + 新会话沿用上次选的模型

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代；现行文件见 [DECISIONS.md](DECISIONS.md)）

- **背景**：智心已接四家厂商，但首启引导页最初只有单个 DeepSeek Key 输入框，只配了 MiniMax/GLM/Kimi Key 的新用户新会话仍从 DeepSeek 开始且引导只判断 DeepSeek。中途试过首启/设置里维护固定默认厂商 `defaultProvider`，但用户指出：既然配了 Key 就能在右侧随时选任意厂商模型，“固定默认厂商”语义混淆且只能落到某厂商默认模型；最终确定改为「记住上次在右侧选的模型」。
- **备选**：A. 保留固定默认厂商 `defaultProvider`；B. 去掉默认厂商概念，新建会话沿用上次在右侧选过的具体模型，首次使用用首个已配置厂商默认模型；C. 不记默认，新会话每次从首个可用厂商默认模型开始。
- **决定**：选 B。首启 `#setup-screen` 用四家厂商下拉（复用 `credentials.status.providers` 状态/掩码/来源）只保存 Key，任意一家已配置即不再自动弹；设置页厂商下拉也只管理 Key，「保存更改」保存待提交 Key 与权限/自判。网关移除 `defaultProvider`/`saveDefaultProvider`/`default.set`/`setDefault`/`credentials.status.defaultProvider`。`SessionManager` 把用户显式 `setConfig('model')` 的具体模型路由值持久化到 `data/last-model.json`（首次无记录时沿用最近更新会话的当前模型，仍无则按 `DEFAULT_PROVIDER_IDS` 顺序选首个已配置厂商默认模型）；新会话按该值过滤可用性后同步 `set_config_option`，上次模型所属厂商 Key 被清除则回退到首个可用厂商默认模型。模型列表继续按当前已配置 Key 过滤（没 Key 的厂商组不出现，`setConfig` 拒绝未配置厂商模型），旧会话通过 `data/model-catalog.json` 同步最新完整目录，Key 增删即时刷新已加载会话。
- **代价与边界**：`last-model.json` 是全局单值，不按工作区分开；只在用户显式切换模型时更新，上次模型 Key 失效期间新会话回退但不覆盖旧值（恢复 Key 后继续生效）；上游目录约定变化或目标模型缺失时按厂商顺序回退，仍可在右侧随时改选具体模型。`config.json` 里旧的 `defaultProvider` 字段不再识别，会在启动时作为未知配置键忽略。
- **证据**：`src/model-options.ts`、`src/config.ts`、`src/server.ts`、`src/session-manager.ts`、`web/index.html`、`support/fake-acp.mjs`；`test/model-options.test.ts`、`test/config.test.ts`、`test/gateway.test.ts`、`test/web-ui.test.ts`（全量 146 条全过）。
