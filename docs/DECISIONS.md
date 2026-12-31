# 智序之灵 设计决策记录（DECISIONS）

> 记录设计取舍。2027-01-01 定向核验：混合架构、冷启动、宿主预算与能力边界；未重新验收全部历史决策。现状和可复查入口见 [实现地图 §2](MAP.md#2-分层架构)。
> 实现细节与导航见 [MAP.md](MAP.md)；运行维护见 [OPERATIONS.md](OPERATIONS.md)；限制汇总见 [已知限制.md](已知限制.md)；已被取代的决策全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md)。

**读法**：状态说明决策是否仍适用。已实现以对应源码为据；已验证要注明版本、方法和范围；设计目标不算现有能力。历史实验保留当时条件，不能外推到当前安装。编号决策首行注明生效、部分修订或已退役；退役正文见归档。

---

## D1 自用桌面壳 + 本地网关，而非 CLI/插件/独立 TUI

> **状态：生效**（截至 2026-12-25）

- **背景**：需要把 DSH 包装成日常好用的桌面聊天客户端，并补审批、会话持久化、用量/余额、权限切换等外壳能力，同时不改 DSH 源码。
- **备选**：只做终端封装；直接改 DSH；套现成聊天前端 + 后端插件。
- **决定**：四层：Tauri 壳（窗口/生命周期/原生外观）+ Node 网关（协议/会话/持久化/安全）+ 无框架单文件前端 + 每会话一个上游 DSH ACP 子进程。
- **代价**：跨进程/跨语言组件多，需维护壳与网关的启动/退出/重启契约；安装包与随包 Node 已具备，但尚未代码签名，公开更新源与自动升级仍待发布阶段处理。
- **证据**：`desktop/src-tauri/src/main.rs`、`src/server.ts`、`web/index.html`、[已知限制.md](已知限制.md) #6。

## D2 一进程一会话，cwd 取会话工作区，空闲回收

> **状态：生效**（截至 2026-12-25）

- **背景**：DSH 沙箱 `workspaceRoot` 取进程启动 cwd，而非 `session/new` 的 cwd；不同工作区/并发 turn 需要隔离。
- **备选**：多会话共用一进程（受 cwd 限制且互相阻塞）；每次提问拉新进程（丢上下文且慢）。
- **决定**：每个 shell 会话对应一个 `dsh --profile acp` 子进程，`cwd=workspace`；创建/prompt/config 后启动 `idleTimeoutMs` 定时器，空闲时 `session/close`+kill 并标 `parked`，下次提问 `session/resume` 续接；网关重启/断连后按残留 `upstreamSessionId` 自动恢复。
- **代价**：多空闲会话会占多进程，靠 `idleTimeoutMs` 控制；回收与提问有竞态（已用 `record.recycling` promise 修复并加测试）；进程 spawn 即 `alive` 但 `initialize`/`resume` 未完，`ensureUpstream` 必须先等 `record.starting` 再判断 `alive`，否则并发请求会收到 DSH `unknown session`。
- **证据**：`fixtures/raw/profile-acp.dump-config.yml` 与 [fixtures/README.md](../fixtures/README.md) §2；`src/session-manager.ts`（`ensureUpstream`/`startUpstream`/`recycle`/`doRecycle`）；`test/gateway.test.ts` 的 idle 回收与回收竞态用例。

## D3 壳侧自落 transcript（`events.jsonl`），不依赖上游重放

> **状态：部分修订**（主体生效；“上游日志（zstd）只用于 telemetry/权限同步”已由 D29 退役，见正文与 D29）

- **背景**：DSH `session/resume` 只恢复持久上下文，不重放历史事件；UI 回放与冷启动摘要必须有稳定数据源。
- **决定**：壳侧把归一化后的事件写入 `data/sessions/<id>/events.jsonl`（`meta.json` 记上游 id/配置），内存只保留最近 `maxEventsInMemory` 条，`session.load` 返回 `trimmed`。UI 回放、今日耗费回填、冷启动摘要都基于它。上游日志（zstd）当时只用于 telemetry/权限同步、不作为 UI 真相；2026-12-23 D29 起智灵已不再读取任何上游日志（用量/压缩/护栏经 `_zhixu/session_event`，旧会话权限由智序在 resume 时自同步，见 D29、已知限制 #4/#9）。
- **代价**：`events.jsonl` 无上限（有意保留真相）；明文落盘靠 ACL/目录权限保护，不做落盘加密。
- **证据**：`fixtures/README.md` §6；`src/store.ts`；[已知限制.md](已知限制.md) #1/#7/#10。

## D4 回环 HTTP+WS + 首帧令牌鉴权 + CSP nonce + 页面导航守卫

> **状态：生效**（截至 2026-12-25）

- **背景**：页面必须拿到网关令牌才能建 WS；同时要防跨站嵌入/脚本注入/API 滥用。
- **备选**：本地 HTTP 无鉴权（太弱）；token 放 cookie/localStorage（WebView 仍能读，和本机读 `data/token` 同级）；复杂 OAuth（自用无意义）。
- **决定**：仅监听回环；HTTP 校验 Host 白名单；WS 校验 Origin；连接后 5 秒内首帧 `auth`，SHA-256 + 常数时间比较；`GET /` 仅顶层文档导航，令牌注入 JSON 时转义 `<>&`，每次响应随机 nonce，CSP 禁止 `unsafe-inline` 与第三方源。保留令牌轮换（4004 断开重连 reload）。
- **代价**：本机任意进程仍可读 `data/token`/页面；`GET /` 的导航头缺失时放行本机脚本（因为本机本就能读 token，只为挡跨站嵌入）。轮换若被 `config.json`/环境变量固定会被旧值覆盖（已文档化）。
- **证据**：`src/server.ts`（`navigationAllowed`/`serveIndex`/`upgradeAllowed`/auth 流程）；`test/gateway.test.ts` 安全用例；[已知限制.md](已知限制.md) #5。

## D5 三层凭据优先级 + `credentials.env` + 最小暴露

> **状态：部分修订**（2026-12-28：凭据优先级已由 D23 改为应用内保存优先于系统环境变量；本 D 的凭据文件分层、最小暴露与审计边界仍生效）

- **背景**：开发期 `.env` 长期被其他脚本共用，不适合当桌面应用唯一凭据；Key 明文不能进日志/前端/响应。
- **决定**：进程 env `DEEPSEEK_API_KEY` > `data/credentials.env` > 仓库上级 `.env`；设置弹窗只写 `credentials.env`（`icacls` 收紧到当前用户/SYSTEM/Administrators，非 Windows chmod 600）；前端只拿掩码与来源；余额查询把 Key 仅发给其配置的 DeepSeek 端点；轮换时需自行同步共用 `.env`。
- **代价**：环境变量或 `.env` 优先级更高时会“遮住”界面保存的值（UI 已提示来源）；仍需用户自己轮换泄露过的 Key。
- **证据**：`src/config.ts`（`loadCredentialLayers`/`buildUpstreamEnv`）、`src/credentials.ts`、`src/billing.ts`；`test/billing.test.ts`、`test/gateway.test.ts` 凭据用例。

## D6 固定 DSH 版本 + 隔离 DSH_HOME + 显式 WebView2 数据目录

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代）；全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md#d6)

## D7 审批 fail-closed 与上下文关联

> **状态：生效**（截至 2026-12-25）

- **背景**：ACP `session/request_permission` 只带 `toolCallId` 与选项；命令/路径/理由是模型给的工具入参；审批是安全边界，不能靠猜。
- **决定**：用 `toolCallId` 回查前序 `tool_call` 的 `title/rawInput` 与 `justification`；拿不到就元数据为空，UI 明确“建议拒绝”。所有非明确 allow 路径一律拒绝：60 秒超时、取消、本轮结束、上游退出、最后一个认证客户端断开、第二个窗口对已结算请求重答。`toolCalls` 在 `hydrate()` 时从 `events.jsonl` 重建，避免网关重启后审批显示未知。
- **代价**：用户离开超过 60 秒任务会被拒（可接受，按需后续调整为区分“无客户端/客户端在线未响应”，见 D17）；多客户端没有单一拥有者语义，靠先答者生效 + 已结算提示。
- **证据**：`src/session-manager.ts`（`onPermissionRequest`/`settle`/`respondApproval`/`onClientCountChange`/`hydrate`）；`test/gateway.test.ts` 审批相关用例；[已知限制.md](已知限制.md) #3。

## D8 部署级权限模式 + 恢复前向旧会话日志追加 knob 事件（fail-closed）

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代）；全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md#d8)

## D9 未文档化 DSH 日志格式集中到 `dsh-session-log.ts`，失败不静默

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代）；全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md#d9)

## D10 冷启动摘要用确定性抽取，不额外调模型

> **状态：部分修订**（2027-01-01 核对。确定性抽取仍生效；旧版只留尾部的策略已由双区摘要替代。）

- **背景**：resume 失败时上游全新，需把历史上下文中关键信息带进下一问；不能让摘要本身增加费用/不确定性或变成新指令。
- **已实现**：恢复上游失败后，新会话的第一问可附加带边界标记的摘要。输入取网关内存窗口内的历史，用户和助手文本先归并、截短；短历史平铺，超出近期预算时，把早期记录提取为结构化归档，近期摘录约占总预算的 62%。默认上限 12,000 字符，不额外调用模型。
- **边界**：独立错误、非允许审批进入问题列表，短历史平铺时不会输出该列表。摘要不能证明某一步执行成功或某项工具不存在。对话沉淀另以 48,000 字符预算复用此函数并调用生成模型；核验任务结论须回到原始事件和工具结果。详见 [已知限制 #2](已知限制.md)。
- **证据**：`src/summary.ts`、`src/session-manager.ts`（`needsSummary` 注入路径）、`test/normalize.test.ts`、`test/gateway.test.ts` 冷启动用例、`scripts/smoke-real-paths.mjs` 步骤 8。

## D11 `raw.jsonl` 默认关闭 + 三档模式 + data 目录 ACL 自动收紧

> **状态：生效**（截至 2026-12-25）

- **背景**：`raw.jsonl` 与 `events.jsonl`/上游会话日志都含明文 prompt 和工具输出；原 `data/sessions` 从工作区继承了 `BUILTIN\Users` / `Authenticated Users` 读权限。只控制体积不控制暴露面。
- **备选**：删掉 raw 能力（失去调试手段）；只收紧 ACL 不关 raw（仍多一份明文副本）；加密落盘（密钥同样防不了同用户进程）。
- **决定**：新增 `config.json` 的 `rawLog`（`off/errors/full`，env `ZHIXU_LING_RAW_LOG` 优先，默认 `off`）；`errors` 只留进程诊断与 JSON-RPC error/unparsed；开启时保留 8MB 上限 + 2 段轮转。网关启动时 `restrictDataDirAcl(dataDir)`：Windows `icacls /inheritance:r` + 仅当前用户/SYSTEM/Administrators `(OI)(CI)(F)`，对现有顶层子项 `/reset [/T]` 重新继承，去掉继承的 Users/AuthUsers/capability ACE，保留完整性标签；DSH 沙箱运行时自行给工作区与 `data/upstream-tmp` 重加 capability ACE。
- **代价**：旧会话目录中已有的事件仍明文（同用户可读）；`rawLog: errors/full` 需要手动改配置并重启；`webview2` 也一起收紧（已实测页面正常加载）；从 `full/errors` 切回 `off` 不会自动删除旧 `raw.jsonl*`，启动日志会提示数量，需手动清理；子项 `/reset` 任一失败会报 `partial` 并通过日志/页面 toast 告警，需要人工检查残留权限。
- **证据**：`src/config.ts`、`src/session-manager.ts`（`rawLog`/`isRawErrorEntry`）、`src/store.ts`、`src/data-acl.ts`、`test/gateway.test.ts` raw 模式用例、`test/data-acl.test.ts`、真实 DSH 验证（受限 ACL 下沙箱工具正常写工作区、raw 未生成）；[已知限制.md](已知限制.md) #10。

## D12 计费：价格表配置化（`pricing.json` + 生效日期）+ 幂等账本

> **状态：生效**（截至 2026-12-25）

- **背景**：ACP 不返回 token 拆分/费用；需要展示上下文、缓存命中、速度与今日估算耗费；成本敏感，要保证不重复计费且重启不丢。
- **决定**：价格表与峰谷规则外置到程序根 `pricing.json`（`config.json` 可用 `pricingPath` 覆盖）：每个模型是带 `effectiveFrom`（北京时间生效日期）的价格条目数组，`costOf` 按每条样本的 `ts` 选择调用当日已生效的最新条目（改价后不会连带重算早先调用）；峰谷规则由 `peak.weekdays`/`windows`/`holidays`/`extraWorkdays` 配置；启动时严格校验（缺失/非法 JSON/字段错误给中文明确错误）。`usage-ledger.ts` 落盘 `data/usage/<日期>.jsonl`，键 `${sessionId}:seq${seq}` 幂等，首次查询从当天 transcript 回填；未知模型/无生效价格不猜价，列入 `unknownModels`；`note` 进入 tooltip。
- **代价**：官方改价需要维护仓库 `pricing.json`（追加条目并更新 `note`）并同步 `src/usage.ts` 的核验日期；程序根 `pricing.json` 是官方核心文件（入 `install-manifest.json`，覆盖前 `sync-installed.ps1` 会备份本地修改），用户自定义价格应放用户目录并用 `pricingPath` 指向；默认 `holidays` 为空，法定节假日仍需人工维护；缓存写入按未命中价；只统计模型 token。
- **证据**：`pricing.json`、`src/usage.ts`、`src/usage-ledger.ts`、`src/config.ts`、`test/usage.test.ts`、`test/billing.test.ts`；[已知限制.md](已知限制.md) #8。

## D13 前端：无框架单文件 + DOM 级复用 + 运行中等待指示

> **状态：生效**（截至 2026-12-25）

- **背景**：自用单机、迭代快；流式块会频繁更新，整份重建会重置展开态；长提示词首步推理期间 DSH 按步缓冲，界面必须显示活跃态。
- **决定**：单文件 HTML/CSS/JS，无构建；所有 markdown 由 `createElement`/`textContent` 构造；transcript 按块 key 复用 DOM，签名用 FNV-1a 哈希保证等长替换也会重渲染；每轮思考/工具合并一个总折叠（滚动放内层 `.group-body`）；运行中在底部渲染脉冲点 +「正在思考…/正在执行工具…」+ 已用耗时（500ms 更新只改 text 节点，不重建）。设置保存顺序改为先 Key 后权限，避免权限已切 Key 失败的半成功。
- **代价**：单文件约 2700 行并随功能增长；有 `test/web-ui.test.ts` 的 jsdom 冒烟/交互测试（连接认证、会话新建与回复流、主题切换、位置自动定位/重试）作为最低回归保障，但复杂样式与真实 WebView2 渲染仍需手动验收。
- **证据**：`web/index.html`（`buildBlocks`/`blockSignature`/`renderBlock`/`renderTranscript`/`updatePendingElapsed`）；`test/web-ui.test.ts`；`CHANGELOG.md`；会话 `71229019…` 长消息回合时间线（+25.7s 首条 thought 一次到达）。

## D14 主题跟随原生标题栏 + 桌面快捷方式图标

> **状态：生效**（截至 2026-12-25）

- **背景**：Windows 快捷方式图标引用 exe 内嵌资源，无法跟运行时主题变化；窗口/任务栏图标可以改。
- **决定**：页面把当前主题上报网关 `/health`；壳每 2 秒轮询，变化时用 DWM 改标题栏三色并用 `WM_SETICON` 切换暖/冷 ico；同时把对应 ico 复制到 `data/desktop-icon.ico`（桌面快捷方式 `IconLocation` 指向它），内容变化后 `SHChangeNotify` 让 Explorer 刷新图标。
- **代价**：快捷方式需一次性改指向 `data/desktop-icon.ico`；Explorer 图标缓存偶尔需 F5；壳每 2 秒一次本地 `/health` 轮询。
- **证据**：`desktop/src-tauri/src/main.rs`（`win_chrome::apply`/`sync_desktop_icon`/主题线程）；`CHANGELOG.md`；快捷方式实测切冷/暖后 `data/desktop-icon.ico` 哈希与日志一致。

## D15 显式降级与 note 哲学

> **状态：生效**（截至 2026-12-25）

- **背景**：上游/日志/协议都可能出现未知形状；静默吞掉会让问题到用户层面才暴露，直接抛错又会中断会话。
- **决定**：未知 ACP update/通知不抛错：保存 `unknown_update` 或 `note(unknown_notification)`（原始线缆仅在 raw 开启时保留）；telemetry、权限同步、resume 失败、冷启动都写 `note` 事件给用户可见反馈；`events.jsonl` 损坏的尾行跳过但保留前面；每类 telemetry 错误每会话只报一次防刷屏。
- **代价**：transcript 可能出现更多系统提示；note 种类需要随功能维护（见 MAP §11）。
- **证据**：`src/normalize.ts`、`src/session-manager.ts`、`src/telemetry.ts`、`test/normalize.test.ts`、`test/telemetry.test.ts`、`test/gateway.test.ts`。

## D16 测试策略：假 ACP 全链路 + 真实 fixtures + 真实 DSH 冒烟分层

> **状态：部分修订**（测试分层原则生效；DSH 私有日志 fixtures 与 `smoke-real.mjs` 已由 D29 删除，智序真实冒烟见 `scripts/smoke-real-paths.mjs`）

- **背景**：真实模型调用慢且计费；纯静态测试又覆盖不到进程/协议/安全边界。
- **决定**：单测用确定性 `support/fake-acp.mjs`（关键字触发慢/崩溃/审批/未知更新/stderr，状态文件持久会话，`FAKE_ACP_CLOSE_DELAY_MS` 模拟关闭延迟）+ 临时目录配置跑完整网关协议；解析/归一化用真实 ACP 录像 fixtures；DSH 私有日志用 9 份真实日志 fixtures 回放；真实 DSH 只放在手动冒烟 `scripts/smoke-real-paths.mjs`（9 步含权限同步）。`rawLog` 测试默认 `off`，需断言 raw 的用例显式 `rawLog:'full'`。
- **代价**：每次 `createGateway` 在 Windows 上会执行 ACL 收紧（小目录开销可接受）；真实冒烟消耗少量 API 费用，不放进 `npm test`。
- **证据**：`test/`、`support/fake-acp.mjs`、`test/helpers.ts`、`fixtures/`、`scripts/smoke-real-paths.mjs`。

## D18 模型下拉统一为两个：折叠 DSH 旧默认模型别名

> **状态：生效**（截至 2026-12-25）

- **背景**：DSH ACP 应用出厂配置的默认模型是旧别名 `deepseek-v4-flash`，而 `dsh-llm-deepseek` 内置目录只有 `deepseek-flash` 与 `deepseek-v4-pro`；`dsh-acp` 的 `model-control` 在发现当前值不在目录里时会把 `{name: resolved.model}` 插到选项最前，于是新会话出现三个选项（旧别名 + 两个目录项），用户切过一次模型后才变回两个。实测真实 DSH `session/new`：`currentValue` 为 `["deepseek-official","deepseek-v4-flash"]`，DeepSeek API 组恰好 3 项。
- **备选**：改 DSH 安装/profile 的默认模型为 `deepseek-flash`（改上游或用户 profile，升级易冲突，旧会话仍可能残留别名）；只在设置里默认切一次模型（多一次配置写入，旧会话仍三个）；前端隐藏第三项（只是展示层，网关/meta/多客户端仍不一致）。
- **决定**：新增 `src/model-options.ts`，`normalizeConfigOptions()` 按 `(provider, canonicalModelId(model))` 折叠重复项、优先保留规范目录项并重写 `currentValue`；真实不同的模型不折叠。网关在创建、恢复、`config_option_update`、`session.setConfig` 与 `hydrate`（旧 meta）处统一调用；`session.load` 返回归一化后的 `configOptions`，前端加载会话优先用它（不依赖 `events.jsonl` 里历史 `config` 事件）, 模型显示名也识别旧别名。计费模块复用同一个 `canonicalModelId()`，避免别名表两处漂移。
- **代价**：会话在用户主动切模型前，上游实际运行的仍是旧别名 `deepseek-v4-flash`（与 `deepseek-flash` 同模型同计费，仅下拉展示归一为 DeepSeek-V4.1-Flash）；未来 DSH 若真的新增第三个规范模型，仍会正常显示，不会被硬限成两个。
- **证据**：`src/model-options.ts`、`src/session-manager.ts`、`web/index.html`、`test/model-options.test.ts`、`test/gateway.test.ts`（`FAKE_ACP_LEGACY_MODEL=1` 用例）、对真实 DSH `session/new` 的探测（带 API Key 时 3 项）。

## D19 内置身份走系统提示 overlay，不写用户 AGENTS.md

> **状态：部分修订**（“不写用户 AGENTS.md”原则生效；`identity.patch.yml` 机制已由 D29/host-prompt 槽位取代）

- **背景**：v0.9.1 为让智灵知道自身身份，曾让 `prepareDshHome` 自动创建/改写隔离 `dsh-home/AGENTS.md` 的受管块。这会把产品内置内容混进用户文件，越过了“用户文件归用户”的边界；内置内容也容易被随手扩张。
- **备选**：继续维护 AGENTS.md 受管块（与用户内容混写，用户无法完全掌控）；压根不做内置身份（智灵新会话不知道自己是谁）；用第三方记忆/插件（过重且引入外部依赖）。
- **决定**：内置身份与用户空间物理分层——`src/identity.ts` 生成应用自有的 `data/identity.patch.yml`，经 DSH `--patch` 注入 `system-prompt`（覆盖时保留原 `personaPrefix` 并追加 `personaSuffix` 身份卡），任何 AGENTS.md 都不由程序自动创建或修改；升级时仅清理旧版受管块标记（块外用户内容保留，只剩块则删空文件）。`config.json` 的 `identity`（默认 `true`）可关闭内置 overlay。内置身份文本由产品决定，当前为精简版两行（见 CHANGELOG 2026-12-20），修改需登记 CHANGELOG。
- **代价**：依赖 DSH `system-prompt` 的 `personaPrefix`/`personaSuffix` 配置与 `--patch` 行为；DSH 升级若改默认 personaPrefix 需同步更新 `BASE_PERSONA_PREFIX`（`docs/subsystems/system-prompt.zh.md`）。内置身份与用户 AGENTS 互不混写，用户全局/工作区 AGENTS 完全自主。
- **证据**：`src/identity.ts`、`src/config.ts`、`src/session-manager.ts`、`src/acp-client.ts`、`test/config.test.ts`；`dsh --profile acp --patch <identity.patch.yml> --dump-config` 验证合成后的 `system-prompt` 同时含 personaPrefix 与 personaSuffix。

## D20 影子工具策略：先只读观察，不做强制拦截

> **状态：生效**（截至 2026-12-25）

- **背景**：审批/权限安全讨论中，容易把「规则引擎、熔断、影响预览、快照、强制校验」当成智灵已有能力；实际 0.9.5/1.0.0 只有权限档位、DSH 写沙箱与逐次提权审批，且本机自用配置是 `danger-full-access`（`approval='never'`，多数危险命令不会触发审批）。Codex 的 `execpolicy` 值得借鉴，但直接引入会带来 Rust sidecar、规则维护和误报成本，也可能把主产品带向过度保守。
- **备选**：直接搬 Codex `execpolicy` 并自动拦截（依赖与维护重、未经本机流量校准、误拦风险）；继续不做任何观察（拿不到真实分布，无法判断规则是否有价值）；只加 UI 提示但无数据支撑（噪声无法量化）。
- **决定**：先做零行为的影子观察（`src/features/policy-shadow/policy.ts`）——只在收到新 `tool_call` 时按模型入参静态分类 `allow/prompt/deny`，写本地聚合统计与 1MB×2 轮转 JSONL；审批请求附带只供展示的 `policyHint`，由前端在原始入参旁提示理由/路径/提权档位与免责声明。**不拦截、不自动应答、不改执行行为、不动默认权限档与身份提示词**；`danger-full-access` 下只审计不拦截。
- **代价**：`data/policy-shadow.json(l)` 会明文记录截断命令/路径摘要（仍受 `data/` ACL 保护，轮转有上限）；规则第一版必然有漏报/误报（变量、通配符、别名、`node -e`/`python x.py` 内部、动态拼接都看不到），只能当观察数据而非安全保证；`prompt`/`deny` 在不启用前不提供强制保护。
- **止损条件**：若影子数据显示自动判定使人工介入变多、常见开发命令被大量标 `prompt`/`deny`，则保持只读审计不启用拦截；启用需另行评审（只对很小的高置信度红线 deny，其余提示/放行），且只有当规则需要 shell 语法解析/DSL 时才考虑引入 Codex `execpolicy` 独立 sidecar（Apache-2.0，保留许可/NOTICE 并登记第三方许可汇总）。
- **证据**：`src/features/policy-shadow/policy.ts`、`src/session-manager.ts`（`applyToolState`/`onPermissionRequest`）、`src/protocol.ts`（`ApprovalPolicyHint`）、`web/index.html`（`renderPolicyHint`）、`test/features/policy-shadow.test.ts`、`test/gateway.test.ts`、`test/web-ui.test.ts`；现状核对见 `docs/已知限制.md` #11。

## D21 受控授权（Scope Card）试做后移除：不显性时不改变模型行为，审批自动放行在自用档位不触发

> **状态：生效**（截至 2026-12-25）

- **背景**：曾为「在合法范围内减少误拒与审批摩擦」试做受控授权：`data/scope.json` 记录授权范围（`scopeType`/`targets`/`note`），`approval-policy.ts` 在 `workspace-write` 下自动放行声明可信目录内的低风险写文件审批、并给高风险命令加 `risk` 标注。早期还向身份 overlay 注入过 `[授权范围上下文]`，后按「不显性」决定移除提示词注入。实际复盘发现：注入移除后，scope 只在本机审批链路里有作用；而自用配置是 `danger-full-access`（DSH `approval='never'`，不发 `request_permission`），自动放行与高风险标注根本不会触发；界面和配置却多出 scope 区域、协议与持久化文件，属空转复杂度。
- **备选**：A. 保留 scope 与自动放行（等将来用 `workspace-write` 时可能有用）；B. 彻底删除 scope-store / approval-policy / `scopedAuth` 配置 / `scope.get`/`scope.set` 协议 / 设置区，审批卡保留影子策略的 `policyHint` 提示。
- **决定**：选 B。删除 `src/scope-store.ts`、`src/approval-policy.ts`、`scopedAuth` 配置、`scope.*` 协议、`hello.scopedAuthEnabled`、`approval_request.risk` 与设置页「授权范围」区；`onPermissionRequest` 只保留原有 `policyHint = buildApprovalPolicyHint(...)`（只读观察，不影响裁决）。自判开关（D22）与影子策略（D20）保留。若未来真的切回 `workspace-write` 且需要审批减负，再按当时需求重新设计（不要恢复一套不触发的配置）。
- **代价与边界**：失去「可信目录自动放行」这一可能性；`danger-full-access` 下危险命令依旧没有二次确认（DSH 协议层不发审批，[已知限制.md](已知限制.md) #12 仍保留该边界）；内容误拒问题本就不由 scope 解决。
- **证据**：`src/session-manager.ts`（`onPermissionRequest` 现只附 `policyHint`）、`src/config.ts`、`src/protocol.ts`、`web/index.html`；`test/gateway.test.ts`、`test/web-ui.test.ts`、`test/config.test.ts`（移除 scope 用例后 118 条全过）。

## D22 自判开关：用户按需开启的条件注入提示（默认关闭）

> **状态：生效**（截至 2026-12-25）

- **背景**：用户要求不再继续研究复杂破甲方案，只做一个开关控制一句提示词：开关开启时才注入，让模型自行判断当前问题是否放宽保守拒答、能放宽到什么程度（判断过程不展示给用户；拿不准时可检索公开同类案例；综合判断）。关闭时完全不注入，沿用「不显性」默认。
- **备选**：A. 任何情况都不注入提示；B. 常驻显式破甲提示（易被识别为越狱框架、攻击面大）；C. 开关控制的条件注入内部判定提示（本决策）。
- **决定**：新增 `config.json` 的 `selfJudge`（默认 `false`）与设置页复选框（`judge.get` / `judge.set`）。开启时在应用自有 `identity.patch.yml` 的 personaSuffix 末尾追加 `src/features/self-judge/prompt.ts` 的默认内部判定提示（可由 `data/self-judge.md` 覆盖，≤8000 字）；关闭时不注入。切换时运行中会话返回 `session_busy`，空闲上游回收后下一条消息生效。不改内置身份五句、不写 AGENTS.md、不改 DSH 宿主。
- **代价与边界**：显式 meta 提示可能被模型识别为越狱框架而更保守，也依赖模型是否真按提示做内部权衡与检索；不绕过模型对齐、云端 `safety_check`/内容审核与硬拒答；效果未验证，不代表研究完成，需 A/B 才能判断是否值得保留；自定义提示词内容由用户负责。
- **证据**：`src/features/self-judge/prompt.ts`、`src/identity.ts`、`src/config.ts`、`src/session-manager.ts`、`src/server.ts`、`web/index.html`；`test/features/self-judge.test.ts`、`test/gateway.test.ts`、`test/web-ui.test.ts`。

## D23 API Key 优先级：应用内保存优先于系统环境变量，支持清除回退；凭据文案重写

> **状态：生效**（截至 2026-12-25）

- **背景**：本机存在系统环境变量 `DEEPSEEK_API_KEY` 时，原优先级（env > credentials > legacy）让设置页保存的新 Key 不生效，状态卡只能显示橙色警告“在这里保存的 Key 不会覆盖它”，换 Key 实际不可用；同时状态卡混排来源/端点/保存路径/警告，信息重复且技术味重。
- **备选**：A. 保持 env 优先，界面禁用 Key 输入并提示去改环境变量（用户想换 Key 必须动系统设置）；B. 改为应用内保存优先，并允许清除回退环境变量。
- **决定**：选 B。优先级改为 `data/credentials.env` > 进程 env > 仓库上级 `.env`（`getCredentialStatus`、`buildUpstreamEnv`、`collectDeepSeekKeys` 同步）；新增 `credentials.clear` / `clearApiKey`（移除本机主 Key 与 Base URL、保留其它条目、清空删文件）供「清除本机保存的 Key」回退；`CredentialStatus` 新增 `envKeyDetected` 用于提示覆盖/回退。设置页文案走「不显性」：弹窗顶部说明与各字段说明段落全部移除，收进 `?` 图标（`title` 悬浮提示）；状态卡只留掩码 + 来源徽标 + `?`（覆盖/回退说明在 title 内），去掉裸保存路径与重复告警；保存成功 toast 显示新掩码。随后再拆出**专用启动配置页**（`#setup-screen`）：未配置 Key 时启动自动进入（不再自动弹设置弹窗，可「稍后」）；设置「连接」区只留状态卡 +「更换 API Key」按钮，点开同一页完成更换/清除（保存状态与主界面共用 `credentials.*` 接口）。界面不再展示或收集 Base URL：启动页只有 API Key 一个输入框，状态卡与 `?` 提示都不出现端点；自定义端点仍可通过 `data/credentials.env` 或环境变量 `DEEPSEEK_BASE_URL` 配置（后端保留读取与规范化）。
- **代价与边界**：若用户刻意用环境变量统一管理 Key，在应用里保存会覆盖它（但不会改系统环境变量本身，清除本机 Key 即恢复）；Base URL 跟随当前 Key 来源分层回退；状态卡只显示掩码，明文不出网关。
- **证据**：`src/credentials.ts`、`src/config.ts`（`buildUpstreamEnv`）、`src/billing.ts`（`collectDeepSeekKeys`）、`src/server.ts`、`web/index.html`；`test/billing.test.ts`、`test/gateway.test.ts`、`test/web-ui.test.ts`（全量 146 条全过）。

## D24 智序显式扩展（M3）：双 flavor 兼容，智序上游不再读/改会话日志

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代）；全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md#d24)

## D25 三层替换边界：智灵与智序固定，仅智心可切换

> **状态：部分修订**（三层边界与仅智心可切换生效；“DSH 回退代码保留作故障兜底”已由 D29 删除）

- **背景**：讨论“智心（模型认知层）、智序（harness）、智灵（桌面壳+网关产品）”是否都应可随意替换。用户 2026-12-21 先收敛为“智心/智序可切换、智灵不行”，随后**再次更正：智序也不能更换，只能换智心**。
- **决定**：智灵（`zhixu-ling` 桌面壳 + 网关 + 前端 + 会话/审批/凭据/账本 + 产品身份）与智序（`zhixu-harness`：agent loop、工具/沙箱/审批、能力层、guard、prompt-contract、会话与压缩策略）都是固定产品组成，不建设通用宿主替换层，也不把“可换 harness”当产品能力；`host-prompt.json` 的 owner 保持 `zhixu-ling`，智序是唯一运行底座。**唯一对外承诺可切换的是智心（模型认知层）**：模型/provider 可配置，但产品名、harness 行为、提示词契约、安全底线与工具权限不随模型切换改变。
- **边界与代价**：智灵/智序固定意味着不投资多 harness 适配与第三方宿主泛化；仓库中现有 `zhixu ↔ DSH` 回退代码仅保留作故障兜底/开发逃生口，不再是产品可替换卖点，也不再围绕它扩展新治理能力（DSH 路径没有 prompt-contract/guard/能力层，行为与智序不同）。智心切换当前只接了 DeepSeek 凭据与模型列表，跨厂商/provider 切换尚未产品化；切换模型时必须保持身份诚实（产品名 ≠ 模型名）、并补各模型的能力/成本/缓存与提示词敏感性验证。
- **智心切换名单（2026-12-21）**：用户限定首版接入四家即可——**MiniMax、DeepSeek、GLM（智谱）、Kimi（月之暗面）**，不再扩大厂商范围。实现时具体模型 ID、端点、上下文窗口与定价以各家官方文档/价格页为准，不凭记忆填写；首版只有 DeepSeek 测试凭据，其他三家需用户提供测试凭据后才能做真实调用验收。
- **落地状态（2026-12-21）**：智序 profile 已挂 pi-ai 三条目录路由（MiniMax/GLM/Kimi）+ DeepSeek 直连，四家在 ACP 模型选项按 provider 分组；真机逐家切换回复 pong 均成功（四家 Key 已配置）。身份卡已改为跨模型口径；设置弹窗已补 MiniMax/GLM/Kimi Key 保存/清除（`credentials.env` 优先于 env/.env）；`pricing.json` 已补 GLM/Kimi/MiniMax（M3/M2.7）官方价，MiniMax-M4/M3.1-Flash 官方按量页未列价暂缺；四家完成 code-fix / missing-read-recovery / persona-harness-identity / long-context 评测全过（详见内部评测报告）；首启引导页已支持选四家厂商并保存 Key；新会话默认沿用上次在右侧选过的模型（见 D26）。仍待：M4/M3.1-Flash 定价、推理强度/视觉/工具审批差异深度评测、压缩触发后的摘要质量对比。
- **证据**：用户 2026-12-21 最终更正与名单限定；相关现状见 `src/session-manager.ts`、`src/identity.ts`、`src/config.ts` 与智序的提示词契约层；上游已有多厂商适配器及 `minimax(-cn)`、`moonshotai(-cn)`/`kimi-coding`、`zai`/`zai-coding-cn` 等目录路由可供接线，但智序当前 profile 只挂了 DeepSeek 直连适配器。

## D26 首启引导页选厂商 + 新会话沿用上次选的模型

> **状态：已退役**（2026-12-23，被 [D29](DECISIONS.md#d29-退役-dsh-回退智灵只接智序智序适配并入核心) 取代）；全文见 [DECISIONS-ARCHIVE.md](DECISIONS-ARCHIVE.md#d26)

## D27 运行状态多厂商余额：三家接口查询，GLM 标注不支持

> **状态：生效**（截至 2026-12-25）

- **背景**：智心切到四家后，右侧运行状态的余额仍是 DeepSeek 专用（只查 `/user/balance`），切到其他厂商后余额缺失/误导。
- **备选**：A. 隐藏余额项；B. 尽量接各厂商公开余额接口，没有公开接口的明确标注不支持。
- **决定**：选 B。`fetchBalances` 并行查询已配置厂商：DeepSeek 多 Key `/user/balance`；MiniMax `GET https://api.minimaxi.com/account/query_balance`（`available_amount`/`cash_balance`/`voucher_balance`）；Kimi `GET https://api.moonshot.cn/v1/users/me/balance`（`available_balance`/`voucher_balance`/`cash_balance`）。GLM 未提供公开余额接口（coding plan quota 端点对当前非套餐 Key 返回“不存在 coding plan”），返回 `unsupported` 提示项不发请求。前端汇总同币种余额并列出明细，Key 增删后刷新；未配置任何厂商 Key 时隐藏。
- **代价与边界**：MiniMax/Kimi 使用国内站端点与人民币元；若用户 Key 属于国际站或计价币种不同会查询失败/币种标注不准，需按端点实际返回调整；GLM 只能提示去控制台查看；余额接口非代理核心链路，失败不阻塞会话。
- **证据**：真机 GET 探测响应（DeepSeek `/user/balance`、MiniMax `/account/query_balance`、Kimi `/v1/users/me/balance`、GLM quota 端点返回 code 500）；`src/billing.ts`、`web/index.html`、`test/billing.test.ts`、`test/web-ui.test.ts`（全量 146 条）。

## D17 推迟项（P2/P3 与发布阶段）

> **状态：生效**（截至 2026-12-25）

按当前共识，以下明确“现在不做、知道边界”：

| 项 | 现状与理由 | 触发/下一步 |
|---|---|---|
| 前端自动化覆盖（P3） | 已有 `test/web-ui.test.ts` jsdom 冒烟；真实 WebView2 样式/滚动/大列表仍靠手动与桌面冒烟 | 引入真实浏览器端到端（Playwright/WebView2）覆盖关键视觉与滚动 |
| 审批超时区分场景（P2） | 统一 60s 超时拒绝（fail-closed 最简单安全） | 区分“无客户端在场”立即取消 vs “客户端在线未响应”可配置更长超时；保持默认拒绝，改动需登记 CHANGELOG |
| 分层冷启动摘要（P3） | 最新 12000 字；早期约束可能被截 | “早期确定性摘录（最早用户约束/改过文件/关键决策）+ 近期原文” |
| 多客户端单拥有者（不修） | 自用单机，先答生效 + 已结算提示足够 | 多窗口协作时再引入会话所有者 |
| `events.jsonl` 上限/加密（不修） | transcript 是真相；密钥防不了同用户进程 | 手动清理旧会话；OS 级隔离或独立账户 |
| 代码签名/公开更新/自动升级（发布阶段） | 配置/数据已迁到 per-user AppData；NSIS 安装器、随包 Node、升级前 DIY 核心文件备份、卸载保留数据与手动只读更新检查已实现；仍未签名、未配置公开更新源，也没有自动下载/回滚 | v1 前确定证书与公开 Release/HTTPS update.json，完成干净 Windows 验收；若以后做自动更新，必须补下载哈希/签名校验、原子替换与回滚 |

## D28 纯发行集差异：内测专属能力迁入特性目录、公开版由构建脚本裁剪

> **状态：生效**（截至 2026-12-25）

- **背景**：2026-12-22 公开版 v1.1.0 是从 `main` 在 `public` 分支手工做减法（删 6 个内测模块 + 改写 8 个核心文件摘接线 + 手改前端/测试/文档，57 文件 +369/−3919）得到的；每次发版都要重做手工改写，容易漏改/漂移，不算真正的「同一份源码、发行集不同」。用户认可「纯发行集差异（只减不增、不改源码）」的方向。
- **备选**：A. 保留 `public` 分支手工减法；B. 核心源码加特性开关或标记块由发布脚本删除行；C. 内测能力迁入独立目录 + 核心经扩展接口按目录发现，公开树只删目录不删核心源码行。
- **决定**：选 C。内测专属代码全部收进 `src/features/<id>/`（`location`/`self-judge`/`policy-shadow`/`zhixu`），前端资源进 `web/features/`、测试进 `test/features/`；核心通过 `LingFeature` 钩子（配置键认领/解析、profile 兼容、系统提示块、上游 prepare/通知/事件/观察/审批补充、WS/HTTP/hello/前端资源、外部主机白名单）装配，`loadFeatures()` 扫目录动态 import，目录不存在即零特性。`scripts/build-public.mjs` 按目录清单删除上述目录与 `release/`，用 `release/public/` 覆盖公开版文档与配置模板，`--verify` 在产物里跑 typecheck + `scripts/run-tests.mjs`。`pi-ai-routes` 多厂商路由补丁回归核心并纳入默认 DSH patch 参数（公开版与内测 DSH 回退路径共用）。版本进入 `1.2.0-dev.1`。
- **代价**：核心多了一层间接与动态目录发现（类型/接线不在单个静态 import 图里，靠 `test/features` 与构建脚本的 `--verify` 兜底）；`config.json` 的特性键校验推迟到特性 `validate/resolve` 且存入 `config.featureValues`（不再是 `GatewayConfig` 上的具名字段）；对外文案（README/CHANGELOG/docs/config.example.json/使用说明）仍在 `release/public/` 逐版维护（不属源码接线）；旧 `public` 分支/worktree 成为历史遗留需在下次发版时清理口径。
- **证据**：`src/features.ts`、`src/features/*`、`web/features/*`、`scripts/build-public.mjs`、`scripts/run-tests.mjs`、`docs/MAP.md` §16、`docs/OPERATIONS.md` §6.0；验证：内测 161 条 + typecheck 全过，公开树 126 条 + typecheck 全过（`<仓库根>-pubcheck`，验证后删除）。

## D29 退役 DSH 回退：智灵只接智序，智序适配并入核心

> **状态：生效**（截至 2026-12-25）

- **背景**：D24 的双 flavor 让同一件事维护两套机制（用量/缓存：显式 `_zhixu/session_event` vs 解析未文档化的 `session.v4.jsonl.zstd`；权限恢复：上游 resume 自同步 vs 改写会话日志；profile 准备：`--dump-config` vs 复制 `~/.dsh` 模板；提示词注入：`host-prompt.json` 槽位合同 vs `identity.patch.yml`），分支藏在 `upstream.prepare` 等特性钩子后面。2026-12-23 凌晨的冒烟事故是直接诱因：`loadConfig(..., features = [])` 第三参可选，冒烟脚本漏传在类型上完全合法，profile 兼容钩子因此没生效，智序 profile 被悄悄装成 `dsh-base`。用户决定：「不再回退 dsh，以后智序与智序之灵浑然一体，只有智心可切换。」
- **备选**：A. 保留双 flavor，只把 `features` 改必传；B. 退役 DSH 回退，智序适配并入核心，`features` 同时改必传。
- **决定**：选 B。
  1. 删除 DSH 回退路径：`telemetry.ts`、`dsh-session-log.ts`、`dsh-session-permission.ts`、`pi-ai-routes.ts`（多厂商路由由智序 profile 自带）与 `src/features/zhixu/`；`LingFeature` 去掉 `profile`/`upstream.prepare`/`handleNotification`/`usesExplicitEvents`/`runtimeName` 钩子，特性只剩配置认领、提示块、只读观察与审批提示、WS/HTTP/前端资源。
  2. 智序适配并入核心：`src/zhixu-ext.ts`（握手校验与 `_zhixu/session_event` 归一化）、`src/host-prompt.ts`（`data/host-prompt.json` 槽位合同；`userPromptFile`/`orgPolicyFile` 成为核心配置键）。
  3. `initialize` 未声明 `_meta.zhixu.protocol === 1` 即启动失败（`error(upstream_start_failed)`），提示把 `dsh.bin` 指向智序；该失败不走「去掉用户 patch 重试」。
  4. `prepareDshHome` 只接受/生成智序 profile（`isZhixuProfile` 按 `dsh.profile.bundles` 是否含 `@zhixu/harness-acp`），不再复制 `~/.dsh/profiles/acp`；`dsh.bin` 不再有指向全局 DSH 的默认值。
  5. `loadConfig(overrides, configPath, features)`、`SessionManagerDeps.features`、`GatewayDeps.features` 全部必传；`createGateway` 不再自行 `loadFeatures()`，由入口加载一次并显式下发。
  6. 旧版 `data/identity.patch.yml`、`data/pi-ai-routes.patch.yml` 启动时自动清理；删除 `scripts/smoke-real.mjs`、`fixtures/capture.mjs` 与 `fixtures/dsh-home/`（含 9 份真实私密会话日志副本）。
- **代价与边界**：
  - 公开版：公开树同样只接智序，而智序是内部仓库，`release/public/` 仍是 v1.1.0（DSH 版）文档。在智序可对外分发之前，`build-public.mjs` 的产物**不可发布**；已发布的 v1.1.0 不受影响。如何处理公开版（等智序公开再发版，或只维护内测版）待用户决定。
  - 配置键与环境变量名沿用 `dsh.bin`/`dshHome`/`DSH_*`，以兼容现有用户配置与桌面壳；是否改名待定。
  - 高德 `AMAP_WEB_KEY` 的优先级同时统一为「`credentials.env` > 进程环境变量 > `.env`」，与 D23 的 DeepSeek Key 同序（此前是环境变量优先，属第四套规则）。
- **证据**：`src/session-manager.ts`（`initializeZhixu`、`startUpstream`）、`src/config.ts`（`isZhixuProfile`、`prepareDshHome`、`loadConfig`）、`src/identity.ts`（`removeLegacyOverlays`）、`src/features.ts`、`test/gateway.test.ts`（非智序上游被拒）、`test/config.test.ts`、`test/zhixu-ext.test.ts`；验证：`typecheck` 通过、全量 147 条通过、真实智序 9 步冒烟全过、公开树构建校验通过（121 条）。

## D30 第五家厂商：腾讯云 TokenHub（2026-12-24）

> **状态：生效**（截至 2026-12-25）

- **背景**：用户「现在给智灵加入第五家厂商吧，腾讯，key 已经有了」。此前 D25 的「首版四家」名单与 `docs/DECISIONS.md` 里 2026-12-21 的「不再扩大范围」是当时的范围约定，现由用户明确追加腾讯。
- **备选**：A. 让上游把 TokenHub 聚合的 170 个模型全挂进腾讯组；B. 只收腾讯自营在线 chat 模型 `hy4-flash` / `hy4`（`hy4-flash` 默认）；C. 复用现有四家里的同名模型（把腾讯当第三方聚合器）——放弃。
- **决定**：选 B。上游 `zhixu/harness-acp/cordis.patch.yml` 在 `llm-pi-ai` 手声明路由 `tencent-tokenhub`（pi-ai 无内置腾讯目录）：`displayName: 腾讯`、`apiKeyEnv: TENCENT_API_KEY`、`api: openai-completions`、`baseURL: https://tokenhub.tencentmaas.com/v1`（广州站）、`compat: { thinkingFormat: deepseek, supportsStore: false }`，两个模型 `hy4-flash`（Hy4 flash）/`hy4`，各 `contextWindow: 1024000`、`maxTokens: 64000`、`input: [text, image]`、`reasoningEfforts: { off:, high: high }`（TokenHub 用 `thinking.type` + `reasoning_effort`，Hunyuan 官方支持 `high`/`no_think`、默认 high；`deepseek` 形态在 off 时发 `thinking: {type:'disabled'}`、high 时发 `thinking: {type:'enabled'}` + `reasoning_effort: high`）。
- **智灵接入**：`credentials.ts` 五家厂商加 `tencent`/`腾讯`/`TENCENT_API_KEY`；`model-options.ts` 路由映射 `tencent-tokenhub` ↔ `tencent`、显示名 `腾讯`、默认模型 `hy4-flash`（`DEFAULT_PROVIDER_IDS` 末位）；`billing.ts` 返回 `ok:false` 的暂不支持项（TokenHub API Key 无公开余额接口，账户/套餐用量需腾讯云 TC3 签名 API 或控制台，不逆向、不发请求）；`usage-ledger.ts` 的 `vendorOfModel` 把 `hy4`/`hunyuan` 归腾讯；身份卡改为五家口径（`DeepSeek/MiniMax/GLM/Kimi/腾讯`，示例含 `Hy4 flash`，仍压缩到 257 字 ≤260 上限）；`pricing.json` 录入官方价（`hy4-flash` 0.5/2/0.02；`hy4` 目录价 6/18/0.3，2026-12-24～2026-12-31 限时 5 折 3/9/0.15，2027-01-01 起恢复）；设置页/首启引导页五家下拉与提示文案；`support/fake-acp.mjs` 的 `FAKE_ACP_PROVIDERS` 夹具加入腾讯组。
- **代价与边界**：`hy4`/`hy4-flash` 支持图片输入（实测 `image_url` 两模型均识别颜色；官方文档称 Hy4 引入视觉），与 DeepSeek Flash 一样可接收粘贴图片；`reasoningEfforts` 只列官方 Hunyuan 文档确认的 `off`/`high`（未把通用协议文档的 low/medium 写进 UI）；TokenHub 的 170 个聚合模型（DeepSeek/GLM/Kimi/MiniMax/Step/MiMo 等）不进腾讯组，避免与四家重复和未验证模型混入；腾讯模型缓存/工具调用需按模型实测（本次真机只验证 pong 与工具调用协议可用）。
- **证据**：智序侧 `zhixu/harness-acp/cordis.patch.yml`、`zhixu/scripts/probe-models.mjs`、`zhixu/cli/test/cli.test.mjs`、`zhixu/scripts/test/probe-models.test.mjs`、`zhixu/DECISIONS.md` 第 28 条；智灵侧 `src/credentials.ts`、`src/model-options.ts`、`src/billing.ts`、`src/usage-ledger.ts`、`src/identity.ts`、`pricing.json`、`web/index.html`、`test/billing.test.ts`、`test/model-options.test.ts`、`test/model-usage.test.ts`、`test/gateway.test.ts`、`test/web-ui.test.ts`；真机经智灵 `AcpProcess` 走真实智序，切 `hy4-flash`/`hy4` 各回复 `pong` 约 1.4s；`probe-models.mjs` 线上 170 / 生效 2、0 模态/上下文差异。

## D31 外置知识库受控写卡边界与知识体检产品化（2026-12-25）

> **状态：生效**（截至 2026-12-25）

- **背景**：dev.17 给会话模型的 `host.context.knowledge` 槽写的是「可自由读写其中的笔记」，但 vault 里同时有 `DistillService` 管理的 `对话沉淀/` 写时快照与用户自己的卡片；模型若改写或删除沉淀/旧卡片会破坏来源与历史，也给「知识库」制造回声。知识体检此前只有运维脚本 `scripts/knowledge-health.mjs`，日常用户无法在应用内触发。
- **备选**：A. 保持「可自由读写」；B. 完全禁止模型写卡，仅靠用户与 DistillService；C. 受控写：允许新增/更新 `项目/`、`偏好与约定/`、`坑与教训/` 卡片，不改不删 `对话沉淀/` 与旧沉淀，写前核对源码/文档、重大改写先问用户；知识体检同时给出应用内入口。体检实现可选复用脚本子进程或把扫描逻辑迁 TS。
- **决定**：选 C。`src/identity.ts` 的 `host.context.knowledge` 改写为受控写规则（保持 ≤210 字与合计 ≤640 字守卫）；`src/knowledge-health.ts` spawn `scripts/knowledge-health.mjs --json`（规则与备份行为单源，10 分钟超时），新增 WS `knowledge.health {apply?}` 与侧栏「知识库」状态行「知识体检」按钮 + 报告面板：默认干跑只展示历史快照/活卡片命中与建议修改，用户点「确认写回」并二次确认后才 `apply:true`（脚本先备份到 `vault/.knowledge-health-backups/`，网关随后增量重建索引）。12 篇旧沉淀保持已标注横幅的快照现状，不改写正文。
- **代价与边界**：受控写仍是提示层约束（用户空间最终受 `permissionMode` 与用户指挥），不是文件系统沙箱；活卡片的模型改写仅在本机模型可用时给出，不可用时报告降级为确定性命中与警告；`knowledge.health` 复用同步 WS 请求，扫描/起草耗时受本机模型影响（前端显示忙碌态）；历史沉淀只加幂等横幅，不声称自动重写旧快照。
- **证据**：`src/identity.ts`、`src/knowledge-health.ts`、`src/server.ts`、`src/protocol.ts`、`web/index.html`、`test/features/host-prompt.test.ts`、`test/knowledge-health.test.ts`、`test/web-ui.test.ts`、`test/gateway.test.ts`、`docs/MAP.md` §5/§8/§9/§11/§14。

## D32 知识库信任开关：模型主动参考但保留不盲从（2026-12-25）

> **状态：部分修订**（2026-12-25 用户采纳智灵自查建议后由 [D33](#d33-知识库治理评测门禁召回排除沉淀固定信任规则与开关收口2026-12-25) 撤掉 `knowledgeTrust` 开关，信任/不盲从规则改为固定注入；开关部分不再成立，其余背景与边界仍有效）

- **背景**：`host.context.knowledge` 自 dev.17/dev.22 只告诉模型库位置、可写卡边界与沉淀时效；模型没有明确授权「先按卡片行动」，也没被提醒卡片可作为可信起点，导致每次都要重新翻源码/文档，增加信任阻力。同时知识库 `知识库索引.md` 仍写旧名「问历史」、未说明卡片与沉淀的优先级、部分卡片细节易过期。
- **备选**：A. 默认注入信任提示（改变所有用户的默认行为与提示词长度）；B. 只优化知识库内容、不改提示词；C. 增加显式开关 `knowledgeTrust`：默认关保持原提示不变；开启后在既有 `host.context.knowledge` 槽追加「把索引与卡片当可靠工作记忆、可先据此行动；但不盲从：与源码/文档/用户指令冲突时以实测为准并指出，对话沉淀仅作旧快照不作行动依据」，同时清理索引旧名/补信任边界。
- **决定**：选 C。默认关闭；`knowledgeTrust` 为布尔配置；`knowledge.configure {trust}` 切换时运行中会话返回 `session_busy`，否则写回并回收空闲上游，让下一次提问重新生成宿主提示词；不新增 `host.*` 槽位键（避免改智序 `PROMPT_OWNERSHIP` 白名单与重建 runtime），关闭时知识块仍受 ≤210 字默认守卫，开启时知识块 ≤300 字；知识库索引与两张项目卡片同步去除「问历史」旧名并补信任/边界章节。
- **代价与边界**：信任是提示层约定，不是强制约束；卡片仍有写时快照/易变事实风险，因此「不盲从」明确以源码/文档/实测/当前用户指令为准；`对话沉淀/` 不因开关变为可信行动依据；切换会使空闲会话上游重建（运行中会话需等本轮结束）。
- **证据**：`src/config.ts`、`src/identity.ts`、`src/protocol.ts`、`src/server.ts`、`web/index.html`、`test/zhixu-ext.test.ts`、`test/distill.test.ts`、`test/web-ui.test.ts`、`docs/MAP.md` §4/§8/§9/§11/§14；vault `知识库索引.md`、`项目/智序之灵本机布局.md`、`项目/智序之灵-源码理解.md`。

## D33 知识库治理：评测门禁、召回排除沉淀、固定信任规则与开关收口（2026-12-25）

> **状态：生效**（截至 2026-12-25）

- **背景**：智灵在 23:10 自查中指出两类结构性问题（用户同意“倾力而为”全面整改）：① 知识库缺少质量评测，检索权重/阈值/兜底层层叠加；`对话沉淀` 在排名阶段参与、送云前才过滤，可能挤名额；接地闸门窗口不一致（ask top10 / 关键词 top6 / 语义救场 top3）且引导文案硬编码示例词；`knowledgeTrust`、`kb-ask-distilled`、`selfJudge`、手写本机模型 tag 等把设计/技术债包装成用户开关。② 数据层没提供卡片新鲜度/来源信号，只靠提示词让模型“信但别盲从”。
- **决定**：
  1. 新增 `fixtures/knowledge-eval/`（13 篇卡片 + 2 会话、34 条 golden 问题）与 `test/knowledge-eval.test.ts`：`recall@1 ≥75%` 且全部命中 top3，后续改检索必须先过此门禁。
  2. `KnowledgeSearchOptions.excludeDistilled` 在召回/打分阶段排除沉淀，`knowledge.ask` 默认启用；仅沉淀命中用 probe 返回 `distilled_only`（零云调用）；`knowledge.search` 仍展示沉淀卡。排序权重改为精选卡片+1.6/沉淀+0.6 > user+1.2 > assistant+1.0 > tool−1.2。
  3. `GROUNDING_TOP_N=6` 统一关键词覆盖率与语义救场窗口（`SEMANTIC_GROUNDING_TOP_N` 同值）；删掉 `knowledgeBoundaryGuidance` 硬编码示例词与失效文案；`answerKnowledge` 提示新增卡片/旧沉淀优先级规则。
  4. 信任/不盲从固定写入 `host.context.knowledge`（不再有 `knowledgeTrust` 开关）；活卡片 frontmatter 约定 `verified: YYYY-MM-DD`，`knowledge-health.mjs` 增 `card-verified-missing`/`card-verified-stale(>180天)` 规则；vault 5 张卡片补齐 verified。
  5. 开关收口：撤 `kb-trust` 与 `kb-ask-distilled` UI（后者留 config 高级项）；`self-judge` 撤设置页 UI 与 `web/features/self-judge.js`（保留 config/实验 API）；本机模型 tag 加 datalist 由 `knowledge.status.localModels` 自动探测；`knowledgeEmbeddings.enabled`/`identity`/`locationContext` 保持 config-only；预算守卫调到知识库≤320/合计≤720 并记录理由。
- **代价与边界**：golden 集为合成小库，真实用户库需后续补真实问题；BM25 手写常数未全面替换，先受评测门禁约束；暴力向量扫表在当前 ~2500 片段规模保留，上万再考虑 ANN；`knowledge.ts` 暂未拆分；`selfJudge` 配置仍可手工开启但不进 UI；`kb-ask-distilled` 若手动设 true 仍会让沉淀参与检索，属高级自担。
- **证据**：`fixtures/knowledge-eval/`、`test/knowledge-eval.test.ts`、`src/knowledge.ts`、`src/identity.ts`、`src/server.ts`、`src/config.ts`、`src/features/self-judge/index.ts`、`scripts/knowledge-health.mjs`、`web/index.html`、`test/knowledge.test.ts`、`test/distill.test.ts`、`test/knowledge-health.test.ts`、`test/web-ui.test.ts`、`test/features/web-ui-features.test.ts`、`test/features/host-prompt.test.ts`、`docs/MAP.md` §2/§4/§5/§8/§9/§11/§14/§16；验证 `npm test` 239/239、真机 WS 与知识库体检。

## D34 位置不占侧栏标签：默认静默系统定位（2026-12-25）

> **状态：生效**（截至 2026-12-25）

- **背景**：用户建议「位置不单独占一个标签栏，改为默认获取系统定位」。位置既是上下文来源又带一整套页面（搜索/地图/手动覆盖），让侧栏多出一个低频标签；而默认行为本就可以自动系统定位。
- **决定**：删除侧栏「位置」标签/pane、地点搜索与地图预览 UI 及 `web/features/location.css`；`web/features/location.js` 只在 `hello.locationEnabled === true` 时静默调用一次 `location.detect`（失败不打扰，保留上次位置）。后端 `location.*`/`map.*`/`/map/static`/`amap.com` 白名单与 `location`/`locationContext` 配置保留（API 可用，前端无入口）；`[位置上下文]` 文案改为「位置默认由系统定位自动获取；用户可在 config 控制」。
- **代价与边界**：前端不再提供手动/搜索改位置入口（需手工调用 WS 或改配置才能覆盖）；定位失败静默，位置上下文按无位置处理；系统定位仅应用启动（页面 hello）触发一次，不实时追踪。
- **证据**：`web/features/location.js`、`src/features/location/index.ts`、`test/features/web-ui-features.test.ts`、`test/features/location.test.ts`、`docs/MAP.md` §4/§5/§9/§14/§16；验证 `npm test` 239/239、真机安装版启动无位置标签且自动定位写盘。

## D35 系统提示词瘦身：只压缩重复表述，保留发现性语义（2026-12-26）

> **状态：生效**（截至 2026-12-26）

- **背景**：用户原则“提示词越少越好、无必要不加；多一点提示词都是对模型的束缚，有些模型已经不需要被教得很多”。实测 dev.25 系统提示固定段 1792 字（92/59/233/834/574），其中能力指针 834 字、宿主三槽合计 574 字含明显重复与示例清单；工具 schema 11662 字符为另一大头。
- **备选**：把能力指针压成纯包名列表（最短，但先验评测 `repo-overview × smart` 0/3）；或只保留短标签（`repo-survey 仓库概览` 仍 0/1，模型退回 pwsh 递归列举）；或整段删掉宿主知识库/位置说明（会丢失受控写卡与不可改边界）。
- **决定**：
  1. 能力入口指针压缩为 `use_capability` 一行用法 + 每包关键短语义 + 权限边界（834→264 字）；`repo-survey` 保留「仓库规模统计（文件/LOC/测试/提交）」作为发现性成本，真机评测 1/1 PASS。
  2. **历史测量，按槽位分列**：身份 260→152、知识库 312→236、位置 165→150 字符。前两项相加为 572→388；三项相加为 737→538（不含拼接符）。原记录 574→390 是当时报告的宿主段长度，不是三槽之和；未重建原请求，不能断定差额来自何种拼接。位置是易变槽，是否注入取决于配置。固定样例归一化后的上限是身份 160、知识库 230、位置 145、总计 520，见 `test/features/host-prompt.test.ts`；这些是字符数，不是计费 token。
  3. 工具 schema 本轮不动，另行审计；其他固定段（智序身份 92、deployment 前缀 59、信任策略 233）保留。
- **代价与边界**：能力指针不再列出完整触发词/长摘要/索引绝对路径，发现性依赖每包一行短语义；过短标签已证明会回退，若后续评测发现其他包漏用，只在对应包补最小关键词而不恢复长摘要。宿主位置块实机长度受真实地址/精度影响略高于固定样例守卫（150 vs ≤145）。
- **证据**：`zhixu-harness` commit `271487bb`（`zhixu/capabilities/src/index.ts`、`zhixu/DECISIONS.md` #31、`ZHIXU.md`）；`src/identity.ts`、`src/features/location/index.ts`、`test/features/host-prompt.test.ts`、`test/zhixu-ext.test.ts`、`test/config.test.ts`；实机新会话日志（system 5 段 1038 字、tools 12 个 11662 字符、首轮 usage `inputTokens 193 + cacheRead 3840` vs dev.25 `227 + 4224`）；`smoke-real-paths.mjs` 9 步 ALL PASS；`npm test` 239/239。

## D36 单仓全量公开与 v1.0.0 基线（2026-12-26）

> **状态：生效**（截至 2026-12-26）

- **背景**：此前采用内测版 / 公开版双仓，公开版由 `scripts/build-public.mjs` 按目录裁剪生成，不含位置与地图、自判开关、影子策略、智者等内测能力，`release/public/` 另维护一套对外文案。定版时确认双仓带来三份文档、两套构建与「同号子集」关系，公开内容长期落后于实现。
- **备选**：A. 维持双仓裁剪；B. 只开一个仓但继续隐藏内测能力（用配置默认关代替目录裁剪）；C. 单仓全量开源，内测能力一并公开，实验特性用默认关闭与文档标注管理。
- **决定**：选 C。删除旧 `zhixu-ling` 仓并同名重建为唯一公开仓，历史清空，当前完整功能作为新的第一版 `v1.0.0`；智序自有层源码 `zhixu/` 与预构建 runtime（`vendor/zhixu-runtime-271487bb.tar.gz`）同仓入库；`release/public/` 与 `scripts/build-public.mjs` 移除；`npm run setup` 从只校验上游改为解压 runtime、重建目录链接并生成配置，实现 clone 后一条命令可用；分发以 NSIS 安装包为主、clone 为辅。四个实验特性中，位置与地图与自判开关默认关闭，智者由前端开关控制，影子策略无配置开关、随特性自动加载。
- **代价与边界**：公开即不可撤回，清理（个人卡片、本机路径、dev 版本号口径）必须在推送前完成并核验；影子策略没有开关，公开用户的数据目录会多出 `policy-shadow.json` / `policy-shadow.jsonl` 统计文件；runtime 压缩包让仓库体积到 60 MB 量级（排除 `.ts`/`.map`/`.pdb` 的预构建产物）；`zhixu/` 源码与 `vendor/` 制品需保持对应关系，改源码要自行重新构建并替换。
- **证据**：`README.md`、`CHANGELOG.md`、`docs/OPERATIONS.md` §6.0、`docs/MAP.md` 元信息块与 §16、`config.example.json`、`scripts/setup.mjs`、`vendor/`；定版前的完整历史归档在交付目录 `zhixu-ling-v1.0.0-基线归档-REV-A`。

## D37 超长流式回复：节点复用 + 纯文本增量追加 + 低频/结束 Markdown 重排（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：D36 后的 REV-B 已把逐 chunk 渲染合并到 rAF + 64ms 窗口，突发 1000 chunk 的墙钟降到约 0.22s，但活动助手块每次签名变化仍由 `renderBlock()` 新建 `.msg.assistant` 并对整条累积文本执行 `markdownToFragment()` 与 FNV hash。真实模型慢节拍、超长回复下，解析/建树成本仍随当前回复长度重复增长。
- **备选**：A. 引入第三方流式 Markdown/增量 AST 库；B. 自研块级/checkpoint 增量解析器，只重解析未闭合尾部；C. 流式期间完全纯文本，结束时只解析一次；D. 混合策略：保留现有安全解析器与短回复实时排版，长回复原位追加纯文本尾部，并低频/结束全量重排。
- **决定**：选 D。活动 `text:<messageId>` 块在流式与收尾期间复用同一个助手 wrapper；<6000 字继续按现有合并帧实时 Markdown 渲染，避免普通回复视觉退化；≥6000 字后用 `Text.appendData()` 更新 `.md-stream-tail`，最多每 500ms 全量 Markdown 重排一次，`turn_end`/错误/非 running 状态在原节点内最终定稿。不使用 `innerHTML`，不改变事件落盘、复制原文与历史会话渲染。
- **代价与边界**：长回复在两个 Markdown 刷新窗口之间会短暂显示未解析的 Markdown 标记；低频刷新仍会对当时全文做一次解析，因此不是严格 O(n)，只是把高频率 O(n²) 常数显著压低。未实现跨 chunk 的块级 AST 增量解析；若未来实测数十万字符回复仍有卡顿，再沿 B 演进。阈值（6000 字、500ms）是当前经验值，由 jsdom 回归与后续性能基线校准，不暴露配置。
- **证据**：`web/index.html` 的 `updateStreamingAssistant()`/`activeAssistantKeys`/`assistantStreamViews`、`test/web-ui.test.ts` 慢节拍长回复与 `STREAM_MD` 跨片段用例（265/265 通过）、`support/fake-acp.mjs` 慢节拍夹具；REV-B 基线报告 `E:\ai产物\规则与基线\智灵性能基线-流式渲染优化-REV-B.md` §3 记录的残留项。

## D38 前端可维护性：暂不框架化/大拆分，先用单源契约与机械门禁止血（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：复审指出 `web/index.html` 已达 5124 行且无框架，同时列举 `MODEL_ID_ALIASES` 前端复制、版本号两处硬编码、`req.risk` 死代码、3 处 DSH 残留文案等“手工同步/复制粘贴”信号。逐项核验当前 v1 主干后发现：别名复制与 `req.risk` 已在 dev.22/v1.0.0 清理，版本运行时已由 `resolveAppVersion()` 读 `package.json`，web 中仅剩旧 `dsh-shell.*` localStorage 迁移键这一兼容字面量；但单文件持续增长、跨层契约缺少防回潮门禁是真实维护风险。
- **备选**：A. 立即引入框架/构建链重写前端；B. 机械拆成多个原生 JS/CSS 文件并改静态资源服务、CSP、安装清单与 jsdom 加载方式；C. 保持无构建单文件，先把已发生的跨层契约收口为后端单源并用测试门禁锁定，同时记录未来拆分触发条件。
- **决定**：选 C。新增 `test/frontend-hygiene.test.ts`，锁定别名/provider 路由、版本展示、`req.risk`、`innerHTML`、DSH 兼容字面量白名单与版本六落点一致性；继续保持 D13 的无框架单文件架构。旧 localStorage 键迁移保留但明确为唯一 DSH 兼容残留，不把后端协议/配置层中的 `dsh.*` 兼容命名误判为产品文案。
- **代价与边界**：门禁不能降低文件行数，也不能替代未来真正的模块边界；它只防止已清理的复制/死代码/硬编码回潮。触发原生多文件拆分的条件设为：单文件超过约 8000 行、同一轮需求需并行修改 3 个以上相对独立 UI 域（会话流/知识库/设置与状态面板），或前端需要可独立缓存/按需加载的资源体积达到明显影响安装与首屏。拆分时优先沿 Markdown、知识库、设置/凭据、状态面板等纯 UI 边界做无构建经典脚本，不引入框架重写；必须同步静态路由/CSP、安装清单、jsdom 资源加载、MAP §9/§14 与打包测试。
- **证据**：2026-12-28 审计（`web/index.html` 5124 行；`MODEL_ID_ALIASES` 仅 `src/model-options.ts` 定义、`src/server.ts` 经 hello 下发；`web/index.html` 无 `req.risk`/`innerHTML`/前端版本字面量）；`test/frontend-hygiene.test.ts`（3 例）、`scripts/set-version.mjs --check`、`docs/MAP.md` §9/§14。

## D39 中断后一键继续：先用最后一轮状态 + 固定续跑提示，不做完整任务引擎（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：真实长审计会话在 `upstream ACP process exited (code=0)`/安装版重启后停在 `turn_end=error`，底层 ACP 会话文件仍可 resume，但产品界面没有「继续」入口，用户需手动输入“继续”并多次调度长任务。
- **备选**：A. 只在文档里告诉用户手动发“继续”；B. 立即实现完整任务计划/检查点引擎（持久化目标、步骤、产物、预算、自动续跑）；C. 先从事件流识别最后一轮中断状态，提供一键发送固定续跑提示，复用现有 `session.prompt` + ACP resume/冷启动摘要。
- **决定**：选 C。`lastTurnWasInterrupted(events)` 只检查最后一个 `turn_end.stopReason` 是否属于 `cancelled/canceled/error/interrupted`；`#continue-btn` 仅在会话空闲、未关闭且最后一轮异常收尾时出现。点击后发送一条对用户可见的固定提示，要求模型依据既有上下文、工具结果和未完成步骤从断点继续。不新增 WS 方法、不隐式注入用户消息、不自动循环续跑。
- **代价与边界**：这是恢复入口而不是可靠的任务状态机；若模型自身没有保留待办清单，固定提示只能引导它从 transcript/上游上下文重建，不能保证精确恢复所有副作用或半途工具调用。按钮判断依赖 `turn_end` 落盘；进程在事件写入前硬崩溃时可能需要刷新/重开会话恢复状态。完整检查点、步骤级恢复、预算与自动续跑留待后续任务引擎。
- **证据**：`web/index.html` 的 `lastTurnWasInterrupted()`/`updateContinueButton()`/`continueLastTask()`、`test/web-ui.test.ts` 的 `CANCELLED_REPLY` 端到端用例、`support/fake-acp.mjs` 夹具；真实会话 `9eb0e79e-af84-4006-9c73-22a9a09c60b2` 的 seq195–200 中断与人工“继续”记录、上游 `816893e2-…/session.v4.jsonl.zstd` 持久文件。

## D40 知识卡先加只读证据契约与重复检测，不自动改写 Agent 产出的卡片（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：真实自审会话先转述过期卡片（4527 行/231 测试/req.risk/DSH 文案），纠正后又在 9 张新卡中重复同一批漂移结论，并把模型自评覆盖率、读取覆盖和当日易变数字写成带 `verified` 的长期知识；现有体检只查退役词、缺失 `verified` 和 180 天 TTL，无法识别“强断言无证据”“短 TTL 事实过期”“审计快照被当活事实”“跨卡重复”。
- **备选**：A. 直接让体检模型自动补 evidence/合并/改写卡片；B. 只在文档中要求 Agent 以后写证据；C. 在确定性 `knowledge-health.mjs` 中新增只读 `evidence`/`crossFile` 报告和 `audit-snapshot` 分类，先暴露问题、形成稳定 schema 候选，不自动改正文。
- **决定**：选 C。frontmatter 支持可选 `evidence`、`ttlDays` 与快照 kind；缺少 evidence 时，对覆盖率/逐行读完/全部实测等强断言报 `claim-evidence-missing`；TTL 过期或有 TTL 无 verified 报证据问题；`audit-snapshot/snapshot/audit-report` 与 `对话沉淀/` 一样按日期快照处理，不进入本机模型定点改写；跨卡归一化后的长主张在 ≥2 张活卡片重复时输出位置。WS 报告新增可选 `evidence`/`crossFile` 字段，旧客户端不受影响。
- **代价与边界**：规则是候选信号而非语义裁判，可能误报修辞性“全部”；YAML 解析仍为轻量正则，不支持复杂嵌套；本轮不迁移/不修改智灵已写出的 57 张卡，也不强制所有旧卡立即带 evidence；尚未把证据契约接入写卡工具/系统提示，因此只能在体检时发现，不能从源头阻止弱证据卡片。自动合并、证据哈希复跑和写卡前拦截留待后续。
- **证据**：`scripts/knowledge-health.mjs` 的 `parseEvidenceContract()`/`findDuplicateClaims()`、`src/knowledge-health.ts` 报告类型、`test/knowledge-health.test.ts` 新增用例；对真实 `T:\zhixu-ling\user\vault` 只读干跑得到 `evidenceCards=2`、`duplicateGroups=1`（前端精读卡 ↔ 源码精读卡），未写文件。

## D41 热更新第一阶段只做前端资源同步 + 认证 WS 重载（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：智灵已有安装清单、只读更新检查、`sync-installed.ps1` 整树同步重启和 ACP 会话 resume，但“热更新”边界混杂：`web/` 本就每请求现读且 `no-store`，而 `src/` 网关模块、Rust 壳、随包 Node/智序 runtime 均不能在原进程内安全替换；真实长任务还曾被同步重启打断。
- **备选**：A. 直接做 Node 模块 HMR/零停机后端热替换；B. 做完整产品自动更新器（下载、签名、原子替换、回滚）；C. 先把已经具备热替换条件的前端层闭环：`-WebOnly` 同步 `web/` + 重建清单 + 认证 WS 广播 `ui.reload`，后端/壳仍走受控重启。
- **决定**：选 C。新增核心 WS 方法 `ui.reload`：仅认证客户端可调用，`sessions.hasRunningSession()` 时返回 `session_busy`；空闲时向所有已认证窗口广播无载荷 `{type:'ui.reload'}`，再回 RPC 结果。新增 `scripts/reload-ui.mjs` 从用户根 `config.json` 解析端口、从 `dataDir/token` 读令牌，供 PowerShell/命令行调用。`sync-installed.ps1 -WebOnly` 只镜像 `web/`、重建 `install-manifest.json`，默认调用重载脚本；`-NoReload` 只落盘。前端收到广播后把未发送草稿暂存 `sessionStorage`，toast 后延迟重载，初始化恢复草稿。
- **代价与边界**：这是“前端热刷新/秒级发布本地 UI”，不是后端 HMR，也不是对外自动更新；`src/`、`scripts/`、Rust、runtime、依赖和 `config.json` 变更仍需重启或重装。广播会刷新所有窗口（令牌模型下均为本机用户窗口）；活动轮次中拒绝服务端广播，但已连接页面若收到旧/其它来源事件仍由前端 `state.running` 做第二道提示。草稿只保留文本，不保留图片附件、预览层或未提交设置；硬崩溃/WS 断开期间错过广播时，下次打开或手动刷新会读最新磁盘资源。完整自动更新仍需签名、哈希、灰度、安装器原子替换、健康检查与回滚。
- **证据**：`src/protocol.ts`/`src/server.ts` 的 `ui.reload`、`scripts/reload-ui.mjs`、`scripts/sync-installed.ps1 -WebOnly`、`web/index.html` 的 `scheduleUiHotReload()`；`test/ui-reload.test.ts`（广播 + CLI）、`test/web-ui.test.ts`（草稿/调度）、`test/sync-installed.test.ts`（仅 web 镜像）；OPERATIONS §1.2 给出本机命令。

## D42 签名策略：Windows 证书暂缓，远程自动更新前必须补自管更新签名（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：用户认可“签名要分场景”的判断，并明确 Windows 代码签名证书/免费 SignPath 准入当前获取成本高，现阶段暂不推进。SignPath Foundation 首轮申请因项目公众信任信号不足未获批；已发布的 v1.0.0 与当前本机安装版均未做 Authenticode 签名。与此同时，D41 的前端热更新只从本机可信仓库复制资源并发送认证 WS 重载，不是从公网下载并执行更新包；现有 release SHA-256 sidecar 与安装清单主要解决损坏、漂移和完整性，不单独证明远程更新来源。
- **备选**：A. 把“签名”整体暂缓，连未来自动更新的来源校验也不做；B. 继续投入商业 CA 证书或立即重新申请 SignPath，以 Windows Authenticode 作为热更新前提；C. 区分 Windows 发布者签名与更新清单信任根：当前本机热更新不要求 Authenticode，暂缓 CA/SignPath；未来远程自动更新先用项目自管签名验证清单和文件，Windows 证书只在公开发布需要 SmartScreen/发布者信誉时再推进。
- **决定**：选 C。当前阶段不购买、不破解、不把 Windows 证书作为本机热更新前置条件；保留 release SHA-256、`install-manifest.json` 与手动发布检查。若未来实现应用自行下载并替换 `web/` 之外的网关、桌面壳、Node/runtime、智序 runtime 或其他可执行文件，必须先建立内置公钥的更新信任根（Ed25519/minisign 清单签名，或 Tauri/更新器原生签名机制），并同时具备逐文件哈希、版本防回滚、临时下载与原子替换、安装后健康检查、失败回滚和最小权限。更新私钥离线保管，不进公开仓、CI 明文变量或安装包。
- **代价与边界**：未签名安装器在 Windows/SmartScreen 下仍可能出现未知发布者提示，新证书/低信誉证书也不能立刻消除信誉警告；自管更新签名只能证明“由持有项目私钥的更新源签发且内容未被篡改”，不能提供 CA 级主体身份背书或 SmartScreen 信誉。若长期只做本机手动同步、手动下载安装和本地 `-WebOnly` 热刷新，则可以不实现远程更新签名；一旦开放自动下载执行，不能以“Windows 证书难搞”为由省略更新清单验签。该决策不改变现有发布仍需用户当次明确授权、tag/Release/资产上传逐次确认的规则。
- **证据**：[CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) 顶部 2026-12-28 口径与 §1–§11；D27 发布/自动更新边界；D41 本机前端热更新边界；`scripts/release.mjs`、`scripts/assemble-stage.mjs`、`scripts/install-manifest.mjs` 与 release `.sha256.txt` 资产约定；2026-12-28 用户明确同意“Windows 证书可先放下，未来自动更新不能省自管签名”的方案。

## D43 网关原地重启：Rust 看护 + 约定退出码，不做 Node HMR（2026-12-28）

> **状态：生效**（截至 2026-12-28）

- **背景**：D41 只闭环 `web/` 前端热刷新；`src/` 网关、协议和 `scripts/` 变更仍需完整重启桌面应用，之前还发生过重启打断长任务。D42 已把远程自动更新/签名/回滚划为后续独立阶段。第三阶段的目标是在不引入 Node 模块 HMR 与远程更新器的前提下，让本机网关代码更新的打断更小、进程切换可验证。
- **备选**：A. 直接做 Node HMR/零停机模块替换；B. 继续每次关闭并重启整个 Tauri 桌面壳；C. 增加认证 `gateway.restart`，网关空闲守卫通过后先广播 `ui.reload`，再以约定退出码 42 优雅退出；Rust 看护线程只对 42 用同一 `GatewayTarget` 重新拉起 Node，保留桌面窗口；同步脚本增加 `-GatewayOnly` 与 `--wait` PID 切换确认。
- **决定**：选 C。退出码 `42` 是 Node 协议常量与 Rust 常量之间的显式契约；Rust 状态新增 `stopping: AtomicBool`，应用退出流程优先置停止标记，看护线程不得在退出过程中重生网关。网关重启前复用活动轮次守卫，广播既有 `ui.reload`，并保留旧 HTTP/WS 进程 1500ms，让 WebView 在旧服务仍可用时重载已同步的新前端；随后 `gateway.close()` 关闭 WS/上游/HTTP 并退出。`restart-gateway.mjs --wait` 通过 `/health.pid` 从旧 PID 变为新 PID 判断重启完成。
- **代价与边界**：这不是 Node 模块级 HMR，也不是零停机：旧 WS 会断开，前端依赖既有 1.5s 重连；活动轮次仍被拒绝，不能中途迁移正在运行的 ACP 轮次。Rust 看护只自动重启显式 42，普通崩溃/语法错误退出不自动循环重启，避免坏版本反复拉起；这类情况仍需完整同步/排障后重启应用。`-GatewayOnly` 不覆盖 Rust exe、runtime、`node_modules`、原生依赖和用户数据；首次部署看护线程本身因旧 exe 不具备该逻辑，仍需一次含 Rust 构建的完整 `-Restart`。本决策不包含远程下载、签名验签、灰度、原子替换或版本回滚（仍按 D42 留给完整自动更新器）。
- **证据**：`src/protocol.ts` 的 `GATEWAY_RESTART_EXIT_CODE/GATEWAY_RESTART_RELOAD_DELAY_MS`、`src/server.ts` 的 `gateway.restart` 与 `/health.pid`、`src/main.ts` 的重启 seam；`scripts/restart-gateway.mjs`、`scripts/sync-installed.ps1 -GatewayOnly`；`desktop/src-tauri/src/main.rs` 的 `supervise_gateway/should_respawn_gateway` 与 Rust 单测；`test/gateway-restart.test.ts`、`test/sync-installed.test.ts`；282/282 Node 测试与 `cargo test` 通过。

## D44 公开化节奏由真实使用与分发需求触发，不按 2.0/3.0 版本象征意义设闸（2026-12-29）

> **状态：生效**（截至 2026-12-29）

- **背景**：v1.0.0 已是首个公开基线；到 2026-12-29，主干已收口 v1.1.0 候选（真实上游 9 步冒烟、NSIS 正式 LZMA 包隔离安装/桌面冒烟/卸载、283/283 测试与多轮 CI 通过），但尚未打 tag 或发布 Release。用户提出“公开版是否等 2.0、3.0 后再有底气正式布局并保证日常更新”。需要明确版本号是兼容性契约，不是成熟度等级，也避免在尚无多用户/多设备规模时提前投入完整自动更新、签名、灰度和公开运营设施。
- **备选**：A. 把公开更新冻结到 2.0 或 3.0，到那时再集中补公开设施；B. 现在就启动完整自动更新器、Windows 签名、灰度/回滚和公开运营体系；C. 将“版本兼容性”和“公开化设施成熟度”分开：1.x 继续承载兼容增量与日常狗食，稳定并获授权后可直接发布公开 1.1.x；2.0 只留给破坏性变更；3.0 仅作为长期成熟度方向，不进入当前设计；自动更新/签名/运营体系由真实多设备、外部用户或高频紧急修复需求触发。
- **决定**：选 C。当前 v1.1.0 候选先作为本机日常使用版本，按真实任务暴露的 P0/P1 闭环；若后续稳定且用户当次明确授权，可发布 v1.1.0 或 v1.1.x 修复版，不必等待 2.0。语义化版本规则保持：`1.0.x` 为兼容修复，`1.x.0` 为兼容功能增量，`2.0.0` 仅在不兼容数据/协议/架构变化、删除既有能力或用户明确决定时使用。远程自动更新、自管签名、灰度、原子替换与回滚仍按 D42/D43 边界，在实际公网自动分发需求出现后立项；早期公开更新继续使用人工 NSIS 安装包、SHA-256、Release Notes 与 `updates.json`。
- **代价与边界**：1.x 公开版不会因版本号小而自动获得“长期日常自动更新”能力；在完整更新器完成前，公开用户仍需手动下载安装。是否发布、何时 tag/Release/上传资产始终需要用户当次明确授权；本决策不授权发布 v1.1.0，也不改变 `updates.json` 在正式发布前保持公开通道 `1.0.0` 的状态。若一直没有破坏性变更，可能长期停留在 1.x；3.0 不预先做架构设计或路线承诺。
- **证据**：2026-12-29 用户同意“当前专注 1.1.x 日常实用打磨；稳定后可发公开 1.1.x；2.0 只留给破坏性变更；3.0 不提前设计；公开自动更新和正式运营等真实多用户/多设备需求出现后再投入”的口径；D27 发布边界、D41 前端热刷新、D42 签名与远程更新信任根、D43 网关原地重启；v1.1.0 候选收口提交 `0d9aebd`、`b829102`、`2f1f7eb` 与 CI `52338905520`、`52339897386`、`52341443911`。

## D45 模型列表只保留每家代表模型：网关展示白名单，不动冻结底座与历史计价（2026-12-29）

> **状态：生效**（截至 2026-12-29）

- **背景**：用户提出“智灵的模型列表是不是没更新了？每家厂商只留具代表意义的模型，太久远的不要”。当日用 `zhixu/scripts/probe-models.mjs` 以五家 Key 只读探测线上 `GET /models`：智序冻结目录（pi-ai catalog + `harness-acp/cordis.patch.yml`）下发的 18 个模型（DeepSeek 2、MiniMax 5、GLM 3、Kimi 6、腾讯 2）在线上全部仍存在，无失效项，目录价格核验于 2026-12-21/24，并非陈旧失效；但列表确实堆积旧型号（MiniMax `M2.7/M2.7-highspeed/M3`、GLM `glm-5.3`、Kimi `k2.6/k2.7-code-highspeed/k3/k3.1-pro-highspeed`），且线上已有目录外新型号 `kimi-k3.2-flash`、`MiniMax-M4-Highspeed`（MiniMax 线上另有 M2/M2.1/M2.5 等更旧型号、GLM 线上另有 glm-4.5～5.2 与 flashx 变体，均不拟收）。
- **约束**：模型目录的权威来源是冻结的智序底座（DSH `0.3.0-rc.3` + 智序自研 patch），经 ACP `model` 配置项下发；智灵网关与前端不持有完整目录，只做归一化、按 Key 过滤与默认选择（D30 腾讯组是智序 patch 手声明的例外）。在网关层无法显示底座目录中不存在的模型；新增 `kimi-k3.2-flash`/`MiniMax-M4-Highspeed` 需要改 `zhixu/harness-acp/cordis.patch.yml` 或 pi-ai catalog、跑 `pnpm run check:zhixu` 门禁并同步安装版 `app/zhixu` runtime，属于底座变更。
- **备选**：A. 改智序上游目录/patch，删旧模型并补新型号（动冻结底座，影响智序 CLI 与其他使用方，升级易冲突，需 90s 门禁与 runtime 重建）；B. 在智灵网关加展示层白名单，只裁剪 ACP 已下发选项，不动底座；C. 不处理，维持 18 项。
- **决定**：选 B。`src/model-options.ts` 新增 `VISIBLE_PROVIDER_MODELS`，每家保留两个代表档（高性价比默认 + 旗舰/特化）：DeepSeek `deepseek-flash`/`deepseek-v4-pro`；MiniMax `MiniMax-M3.1-Flash`/`MiniMax-M4`；GLM `glm-5.3-flash`/`glm-5.4`；Kimi `kimi-k2.7-code`/`kimi-k3.1-pro`；腾讯 `hy4-flash`/`hy4`。新增 `filterVisibleModels()` 并并入既有唯一过滤入口 `filterConfigOptionsByProviders()`（先按已配置 Key 隐藏整组，再裁代表模型），SessionManager 全部出口（hydrate/resume/create/config 通知/setConfig 的 `resolveModelConfig` 与失败兜底）自动生效。规则：未知 provider（测试假上游、未来第六家）原样保留；已登记厂商组内白名单零命中时 fail-open 保留整组，避免上游换代后下拉清空锁死；过滤只裁选项、不静默改写 `currentValue`，当前值失效后的回退与 `session/set_config_option` 切换仍由 `resolveModelConfig` 既有链路完成（老用户记住的 `MiniMax-M3` 等被隐藏模型会在新会话/恢复时自动迁到新默认）。MiniMax 默认模型由 `MiniMax-M3` 改为 `MiniMax-M3.1-Flash`（M3.1 代轻量档、价格更低，与其余四家“flash/code 默认 + pro 旗舰”结构一致；DeepSeek/GLM/Kimi/腾讯默认不变）。
- **代价与边界**：① 白名单是产品策略，上游新增模型默认不显示——`kimi-k3.2-flash`、`MiniMax-M4-Highspeed` 需后续扩白名单并在智序底座目录/patch 声明后才可达；② `pricing.json` 不删除任何被隐藏模型的价格，历史会话与 `usage.models` 面板仍按原模型计价（`usage.test.ts` 全目录价格覆盖断言保留）；③ `data/model-catalog.json` 是上游全量目录缓存，不手动清理，白名单在读取/出口时生效；④ Kimi K2 系列官方曾计划 2026 年底下线，2026-12-29 实测 `kimi-k2.7-code` 仍在线且是代码特化默认（基线评测 3/3），暂保留；若该模型下线导致切换失败，再按 probe 结果把 Kimi 默认迁到 `kimi-k3.1-pro`（或届时已入目录的 `k3.2-flash`）；⑤ 腾讯 TokenHub 聚合的 175 个第三方模型继续按 D30 不进腾讯组。
- **证据**：`zhixu/scripts/probe-models.mjs --env-file T:\mostidea\.env`（2026-12-29，五家 `ok:true`、`effectiveNotInLive:[]`；临时报告不入库）；`src/model-options.ts`（`VISIBLE_PROVIDER_MODELS`/`filterVisibleModels`/`filterConfigOptionsByProviders`/`DEFAULT_PROVIDER_MODELS`）、`test/model-options.test.ts`（+3 例：全量 18+未知组裁剪为 10、fail-open 与扁平形态、默认模型必在白名单）、`test/gateway.test.ts`（MiniMax 默认断言改 M3.1-Flash 并补组内单项断言）；`npm run typecheck` 通过、`npm test` 287/287；对安装版真实 `data/model-catalog.json` 只读过滤验证输出五家各 2 项；安装版同步与真机下拉验证见收尾记录。

## D46 接入首批底座外新型号：智序薄覆盖 + 白名单扩到 12 个（2026-12-29）

> **状态：生效**（截至 2026-12-29）

- **背景**：D45 精简后，probe 显示线上已有两个冻结 pi-ai 1.9.0 目录之外的当代新型号——`kimi-k3.2-flash`（Kimi 首个 Flash，2026-12-27 前后上线；1M 上下文、text/image/video、reasoning low/high/max 默认 max、thinking only 不可关、动态工具；官方价 2/8/0.04 元）与 `MiniMax-M4-Highspeed`（M4 同能力的 2~3 倍速 SKU，>200 t/s；国内价 10/40/0.6 元，恰为 M4 两倍）。用户对「更新底座目录 + 补价格 + 真机验证」的完整闭环方案回复「做」。
- **备选**：A. 升级 pi-ai 依赖或改 `packages/` 内置 catalog（动冻结底座 `zhixu/` 外路径，需 upstream-patches B 类登记、上游 lib 重建与全量 runtime 打包）；B. 用 `zhixu/harness-acp/cordis.patch.yml` 的 pi-ai 原生薄覆盖（`models` 显式列表，稀疏旧 id 经 `...base` 继承目录，新型号补字段），只改智序自研区；C. 只在智灵定价/白名单层加 id（ACP 不下发，无法选中，无效）。
- **决定**：选 B + 智灵展示层承接。① 智序仓 `944ab198`（本地提交，按规约不推远端）改 `zhixu/harness-acp/cordis.patch.yml`：`minimax-cn` 列 5 个稀疏旧 id + `MiniMax-M4-Highspeed`（ctx 1,000,000、maxTokens 262144、text/image、五档 reasoning、`compat.forceAdaptiveThinking`）；`moonshotai-cn` 列 6 个稀疏旧 id + `kimi-k3.2-flash`（ctx 1,048,576、**maxTokens 131072**、text/image、reasoning low/high/max、镜像 k3.1-pro 的 openai thinking compat 六字段）。② 智灵 `VISIBLE_PROVIDER_MODELS` 扩为 12 个（MiniMax/Kimi 各 3，新增 id 追加在组尾，顺序由上游目录决定）；默认模型不变（MiniMax M3.1-Flash、Kimi k2.7-code），K2 系列官方 12 月底下线但老 Key 当日仍可用且 k2.7-code 是评测 3/3 的代码特化档，等真实下线/报错再按 D45 预案迁默认。③ `pricing.json` 补两型号 2026-12-29 官方价（历史价格与其余 16 个目录模型全部保留）。
- **关键坑（取证后修复）**：首版给 k3.2-flash 镜像 pi-ai 目录 k3.1-pro 的 `maxTokens:1048576`（pi-ai 把官方「最大可设 1048576」写成了该字段；官方默认 `max_completion_tokens=131072`），真机 `session.setConfig` 被智序 compaction-basic 拒绝（预留 1048576 = 上下文 1048576，消息预算为 0）。守卫预留值只取 patch 条目**显式** `maxTokens`（`configuredMaxTokens`），稀疏旧条目的继承值不进映射故不触发；改显式 `131072` 后通过。另：patch compat 字段受协议门控，`supportsMidConvoSystemMessages/ToolChanges` 仅 anthropic-messages 提供，写在 openai-completions 的 Kimi 条目会被 `resolveRouteModels('strict')` 直接拒绝（probe 首跑抓到），已移除。
- **部署与验证**：安装版 runtime 是 pnpm 打包的 TS/数据文件树，本次仅 yml 数据变更，外科式复制到 `T:\zhixu-ling\app\zhixu\node_modules\.pnpm\@zhixu+harness-acp@file-zhi_1c09fc1885cde00ef746233e84ad3fcc\node_modules\@zhixu\harness-acp\cordis.patch.yml`（原件备份 `cordis.patch.yml.bak-20261229-042603`，哈希与源一致）；下次官方 `build-runtime.mjs` 重建自然携带已提交源。智灵 `npm run typecheck` 通过、`npm test` 287/287（扩展 model-options/usage 既有断言，未增用例数）；`sync-installed.ps1 -GatewayOnly -WaitForIdle` 看护式重启成功（PID 28368→28640，`gateway.restart-ready`、integrity ok）。真机 WS 新建临时会话（验完 `session.delete`）：下发目录恰为 DeepSeek=2/MiniMax=3/GLM=2/Kimi=3/腾讯=2 共 12；两新型号 `setConfig` 均粘住，各发「只回复 pong」均 `end_turn` 且文本为 `pong`，`telemetry.model` 分别为 `MiniMax-M4-Highspeed`（in 2161/out 32/cacheRead 1920）与 `kimi-k3.2-flash`（in 156/out 73）。
- **代价与边界**：① patch 里一旦写 `models:` 即整体替换该路由服务集，未来 pi-ai 升级自带的新型号不会自动出现，需在列表补稀疏 id（probe 的 `liveNotInEffective` 会持续报漂移）；② 两个新型号只做了单轮连通+协议+遥测真机验证，未跑 agentic 评测，故不擅自切换默认；③ 安装版 runtime 的 `runtime.json` commit 仍显示 `271487bb`（外科 patch 不更新构建元数据），实际智序代码=冻结基线 + `2f8b49b2`（10k 红线守卫）+ `944ab198`（本变更），下次整树重建后元数据归位；④ `kimi-k3.2-flash` 官方指南页有「暂未上线 API 开放平台」旧文案，但定价页、官方微博与本机 Key 实测 `/models` 与真实对话均可用，按实测为准并记录该文档矛盾。
- **证据**：智序仓 `944ab198`、`zhixu/DECISIONS.md` 第 8 节第 11 条；智灵 `src/model-options.ts`、`pricing.json`、`test/model-options.test.ts`、`test/usage.test.ts`、CHANGELOG/MAP；`zhixu/scripts/probe-models.mjs` 严格解析（MiniMax 生效 6/Kimi 7、`strictFailures=[]`）、`pnpm run check:zhixu` 7/7 两次 PASS（94.1s/86.2s）；真机 WS 冒烟脚本输出（临时脚本 `zz-new-models.mjs` 验证后删除）。

## D47 快下架的型号不收：移除 Kimi K2 并修复同厂商迁移（2026-12-29）

> **状态：生效**（截至 2026-12-29）；同日用户在 D46 收尾后追加指令「快下架的直接不收」。

- **背景**：D46 把 `kimi-k2.7-code` 留作 Kimi 默认（当日老 Key 仍在线、代码特化评测 3/3），并记录「K2 官方计划 2026 年 12 月底下线，下线后再迁」。用户明确纠正：即将下架的型号不进精选列表，不必等真正报错。官方时间线：Kimi K2 系列 2026-10-31 起对新注册用户停开、计划 12 月底下线全部 K2（平台定价/模型文档与公告）。
- **决定**：① 展示白名单 `VISIBLE_PROVIDER_MODELS.kimi` 去掉 `kimi-k2.7-code`，只保留 `kimi-k3.1-pro`（旗舰）与 `kimi-k3.2-flash`（新默认），精选总数 12→11；K2 其余 id（k2.6/k2.7-code-highspeed/k3/k3.1-pro-highspeed）本就已隐藏。② `DEFAULT_PROVIDER_MODELS.kimi` 改为 `kimi-k3.2-flash`（与其他四家「低价 Flash 默认 + 旗舰档」结构一致；该模型 D46 已真机连通，定价 2/8/0.04 元）。③ **不收的边界是产品精选层**：`pricing.json` 保留 K2 全部价格（历史会话/`usage.models` 仍可计价）；智序底座 `cordis.patch.yml` 的全量 `models` 列表不动（它是上游服务集与 probe 漂移监控的权威来源，智灵白名单才是「收不收」的产品策略；若从 patch 删除，旧会话恢复时上游路由也会失效，反而缩小回退空间）。
- **修复的真实迁移缺陷**：排查 WS 行为时发现，旧会话当前值被白名单隐藏后，`SessionManager.resolveModelConfig` 调 `chooseModelValue`——它按 `DEFAULT_PROVIDER_IDS` 顺序返回第一个已配置厂商的默认；当用户五家 Key 全配时，钉在 `kimi-k2.7-code` 的旧 Kimi 会话会被**跨厂商跳到 DeepSeek**，而不是留在 Kimi 换新默认（D45 文案声称的「迁到新默认」只在仅配该厂商时成立）。新增 `replacementModelValue(options, staleValue, configured)`（`src/model-options.ts`）：解析失效值的 provider，若该厂商仍已配置且组内有可见模型，优先 `preferredModelValue` 取同厂当代默认/首个可用；否则才退回 `chooseModelValue` 跨厂商选择。`resolveModelConfig` 的「记忆值失效」（preferRemembered）与「当前值失效」两个分支都改调它；resume/create 路径既有 `modelToApply` 上游同步与失败 note 机制不变。
- **不做的事**：未给 `session.setConfig` 增加「隐藏值拒绝」——UI 只可能发送白名单内值，旧客户端发隐藏值属不可达边缘路径，现有上游接受后经 resolve 本地迁移，扩大契约（新错误码/前端提示）超出本次诉求；未跑 k3.2-flash 的 agentic 评测，默认迁移依据是官方定位/价格与单轮+协议验证，K2 下线后若评测发现代码能力回落再调整。
- **验证**：`npm run typecheck` 0 错；`npm test` **289/289**（新增 `replacementModelValue` 纯函数 6 断言用例与网关级「旧 Kimi 会话 load 迁移」用例，后者验证响应与 meta 落盘均为 `kimi-k3.2-flash`）；`sync-installed.ps1 -GatewayOnly -WaitForIdle` 看护重启成功（PID 12200→236，integrity ok）。真机生产 WS：新会话目录恰 11 项、Kimi 组仅 `kimi-k3.1-pro`/`kimi-k3.2-flash`；播种一个 currentValue 钉 `kimi-k2.7-code` 的旧会话 meta，`session.load` 返回 current `kimi-k3.2-flash` 且 Kimi 组为两项；验证用临时会话全部删除，并把验证过程改写的全局 `last-model.json` 恢复为用户原值 `["deepseek-official","deepseek-flash"]`。
- **证据**：`src/model-options.ts`（`VISIBLE_PROVIDER_MODELS`/`DEFAULT_PROVIDER_MODELS`/`replacementModelValue`）、`src/session-manager.ts`（resolve 两分支）、`test/model-options.test.ts`、`test/gateway.test.ts`、CHANGELOG/MAP；真机脚本输出（`zz-kimi-verify.mjs` 用后删除）。

## D48 预留通用 MCP 插槽，不写智觉专用接口（2026-12-29）

> **状态：生效**（截至 2026-12-29）；用户提出「目前智觉什么水准？先让智灵预留接口，等我满意智觉之后再给智灵调用，你怎么看」，在「通用 MCP 插槽 / 只登记决策不改码 / 插槽 + 智觉 MCP 雏形」三选一中明确选定通用插槽。

- **背景**：智觉（`T:\mostidea\zhixu-vision`，2026-12-29 立项的独立视觉创作能力包，一期已实现脚本→Edge TTS 配音→词边界字幕→HTML/SVG 代码画面→html2mp4 确定性渲染→双-pass 响度归一→QC 的 CLI 全链路并出片）当前成熟度仅 alpha 早期：脚本为手写 JSON、agent 创作—视觉自评闭环未验证、只有 CLI 无 MCP/API/UI。用户判断节奏应为「智灵先预留接口，满意后再真正调用」。代码核查发现：冻结底座 `zhixu-harness/packages/acp/src/mcp.ts` 的 `mountAcpMcpServers` 与 ACP `session/new|resume` 透传已实现 stdio/HTTP MCP 挂载（强制 stdio `command` 绝对路径），断链只在智灵 `src/acp-client.ts` 两处硬编码 `mcpServers: []` 与 `config.ts` 缺配置键。
- **备选**：① 在主树加智觉专用桩（`zhijue` 配置块/WS 方法/`src/features/zhijue` 占位）——契约会随智觉迭代返工，且在公开仓背负 MAP/测试/许可面，违反「无当前消费者的抽象」；② 只在 DECISIONS/Obsidian 登记未来 L1 契约，主树零改动——最省但「预留」不落地，底座已有的插槽能力没接上；③ 通用插槽 + 同期实现智觉 MCP Server 雏形但默认不启用——会在未稳定的工具契约上提前投入；④ **通用 `mcpServers` 配置插槽（选定）**：默认空数组、行为零变化，任何 MCP Server（含未来智觉）满意后只改用户 config.json 即接通，主树无需再改代码。
- **决定**：新增 `src/mcp.ts` 做 ACP 线缆形状的严格归一化（兼容配置友好的 env/headers 对象形式；相对 command 相对 config 目录绝对化；输出匹配底座「无 type 才是 stdio」的实际分支，剥除用户可能书写的 `type:'stdio'`）；`config.ts` 增加核心键 `mcpServers` 并入 `CONFIG_KEYS` 与示例模板；`AcpProcess.newSession/resumeSession` 增加形参，`SessionManager` 两处从 `this.config.mcpServers` 透传。不新增 WS 方法、不新增提示词块（不碰 10k token 红线）、不内置 server、不改前端。安全模型沿用 config.json 与 `dsh.bin` 同级信任：能写 config.json 即等同于能指定上游可执行入口；MCP server 进程在智序会话权限下运行，审批仍走既有 ACP `session/request_permission` 与 sandbox。
- **代价与边界**：① 非空 MCP 的「网关→智序 ACP→工具进入模型工具表→审批→调用」全链路本次未做真机验证（底座测试夹具注释称 mcpServers 在测试替身中 unimplemented；真实 `mcp.ts` 有挂载实现），证据仅到归一化单测与 JSON-RPC 载荷捕获；首个真实 server（计划为智觉薄 MCP：`zhijue_render/preview/check`）接入时必须补端到端证据与安装版同步验证。② 配置不支持 SSE transport（底座 `mcp.ts` 明确拒绝），仅 stdio 与 streamable-http。③ 安装版不会自带智觉：`sync-installed.ps1` 只同步智灵主树，智觉位置（开发树 `T:\mostidea\zhixu-vision`）与 ffmpeg/Chrome 依赖须在用户 config 的 server 声明中显式给出绝对 command。④ 通用插槽对所有 MCP 一视同仁，未来若要做 server 白名单/前端管理 UI/产物画廊属于 L2，另行决策。
- **验证**：`npm run typecheck` 0 错；`npm test` **299/299**（新增 `test/mcp-servers.test.ts` 10 例：归一化/校验 8 例 + ACP 透传 2 例；首轮全量仅 MAP 三道集合门禁红，补登记后复跑通过）；MAP §4/§8/§12/§14 与 CHANGELOG 同一提交同步。
- **证据**：`src/mcp.ts`、`src/config.ts`（CONFIG_KEYS/GatewayConfig/loadConfig）、`src/acp-client.ts`、`src/session-manager.ts`、`config.example.json`、`test/mcp-servers.test.ts`、`docs/MAP.md` §4/§8/§12/§14；底座侧 `T:\mostidea\zhixu-harness\packages\acp\acp\src\mcp.ts` 与 `src\index.ts`。

---

## D49 智觉以「仓内独立能力子树」随智灵公开，开发主树保留私有完整史（2026-12-30）

> **状态：生效**（截至 2026-12-30）；用户在「独立公开仓 / 并入智灵仓 / 先审快照 / 暂不开源」中明确选择「并入智灵仓·直接执行」，原话意图：「我想的是随智灵一起开源，因为智觉是智灵的一部分」。

- **背景**：智觉 zhixu-vision（智序体系视听内容生产层，v0.3.3：62 测试、10 题双轨评测、云健 D 配音+发音词典、EF-01~06 清零、stdio MCP Server 五工具、豆包 CLI 导演 spike 端到端验证）在独立本地仓 `T:\mostidea\zhixu-vision` 高速迭代（无远端，多个本地提交）。智灵公开仓（GitHub+Gitee `zhiqiluo15/zhixu-ling`，MIT，Copyright 罗智奇）的 LICENSE 只覆盖该仓代码；智觉不在智灵主树、安装版或其 git 历史中，「随智灵开源」需要具体的公开动作。开源审计确认：智觉 60 个跟踪文件零密钥/凭据扫描命中，依赖许可兼容（MCP SDK/html2mp4/zod/msedge-tts 为 MIT，puppeteer-core Apache-2.0，ffmpeg-static GPL-3.0-or-later 但二进制不入 git），提交邮箱已随智灵公开；但 eval 真题 r1–r5 盲评含内部备份文件名/完整 SHA256/端口 8801/D45–D48 代号，且这些内容已在智觉本地提交史中，首次 push 后删除无效。
- **备选**：① 建独立 `zhiqiluo15/zhixu-vision` 公开仓（边界最清，但多一摊公开远端与运营面，不合用户「随智灵、是一部分」心智）；② 把整个智觉仓（含 `.git` 史与全部 eval）直接并入公开仓（公开不可逆，内部运维细节与本机路径全部暴露）；③ **仓内发布快照子树（选定）**：智灵公开仓新增 `capabilities/zhijue/`，由私有主树白名单脚本生成脱敏快照，根 MIT 覆盖，开发史与内部资产不公开。
- **决定**：新增 `capabilities/zhijue/`（49 文件）：复制智觉 git 跟踪文件中除 r1–r5 考题/评审、完整 scorecard、内部 CHANGELOG 之外的全部内容（`src/bin/skills/examples/test/docs`、h1–h3+a1–a2 虚构考题与盲评 JSON、eval 协议/脚本、package 与 lock、.gitignore），加入公开 README（能力/快速开始/MCP 接入/目录/路线/第三方免责）与 MIT LICENSE 副本；Markdown 中作者本机路径（`T:\mostidea\zhixu-vision`、`T:\zhijue-studio`、`E:\ai产物\智觉`）占位化，SKILL 顶部插入公开版说明。生成器固化为智觉主树 `scripts/sync-opensource-snapshot.mjs`（`git ls-files` 白名单 + 排除正则 + 可重复重建目标目录），README 模板 `scripts/opensource-readme.md` 随智觉私有仓版本管理；智觉 `package.json` 补 `license:"MIT"`（保留 `private:true` 不发 npm）。智觉开发主树、完整 `.git` 史、r1–r5 内部 eval 与媒体继续留在私有本地仓（自动本地提交授权不变，不建远端）；以后里程碑重跑同步脚本→智灵 CHANGELOG/MAP 登记→随 main 双推 GitHub+Gitee。M4 接通智灵时，`config.json` 的 `mcpServers` 声明（D48 插槽）command 可用智灵自带 Node 指向 `capabilities/zhijue/src/mcp-server.mjs`（先在该目录 `npm ci`）或开发主树。
- **代价与边界**：① 公开快照滞后于主树（按里程碑同步，非每提交）；② 子树是独立 ESM/Node 体系，不被智灵 `tsconfig.json` include 与 `scripts/run-tests.mjs` 发现（实测 typecheck 0 错、299/299 不变），不进 `sync-installed.ps1` 镜像集、NSIS 安装包与智灵运行时，故本次免 T 盘同步/重启/真机 WS；③ `eval/calibrate-speed.mjs`、`archive-baseline.mjs` 等保留作者本机 ROOTS（README 已声明属评测/开发工具，外部使用需改路径）；④ ffmpeg 二进制由 `ffmpeg-static` 安装期下载（GPL 构建），若未来随智灵安装包再分发须履行 GPL 二进制许可义务；msedge-tts 为非官方在线服务无 SLA；⑤ 快照公开后被抓取/fork 不可真正收回，故脱敏在首次推送前完成（已做终检：内部哈希/ID/密钥 0 命中，「罗智奇」仅出现在 LICENSE/README 版权行）。
- **验证**：`node scripts/sync-opensource-snapshot.mjs` 输出 copied=47+README/LICENSE、excluded=13；`Select-String` 终检 `77E33DD9|7F5F3825|r1-backup|2490439298|2640389224807140|sk-…` 0 命中；最大文件仅 package-lock 72KB/源码 30KB，无媒体二进制；智灵 `npm run typecheck` exit 0、`npm test` **299/299 pass / 0 fail**（Node v24.24.0，满足 ^24.22.3）。
- **证据**：`capabilities/zhijue/README.md`、`capabilities/zhijue/LICENSE`、`capabilities/zhijue/eval/REVIEW-PROTOCOL.md`；生成器 `T:\mostidea\zhixu-vision\scripts\sync-opensource-snapshot.mjs` 与 `scripts\opensource-readme.md`（随智觉本地仓提交）；本 CHANGELOG 同条目、MAP §1 与头部增量行。

---

## D50 首个真实 MCP server 接通：ACP 必填数组与 prompt-contract 段白名单（2026-12-30）

> **状态：生效**（截至 2026-12-30）；用户批准「可以」继续把智觉 MCP 接入已安装智灵并做到真机闭环。结论：**MCP 工具链路已打通，`zhijue_validate` 真机调用成功；对话内完整出片 M4.2 未验收**。

- **背景**：D48 只验证到 normalize 单测与 JSON-RPC 载荷，D49 的智觉开源快照也不进运行时；本次在用户 `T:\zhixu-ling\user\config.json` 配置真实 stdio server（`name:"zhijue"`，command 用安装版 `T:\zhixu-ling\app\runtime\node\node.exe` 绝对路径，args 指向 `T:\mostidea\zhixu-vision\src\mcp-server.mjs`）。独立握手已证明智觉 MCP 五工具与 `zhijue_validate` 正常，但经智灵 WS 创建真实会话时失败。排障中曾误判为「安装版 `@deepseek-ai/dsh-acp` 是缺少 `mountAcpMcpServers` 的旧构建」；对安装版编译产物插桩后纠正：挂载代码存在且会被调用，问题在更上游的入站声明解析。
- **真因一：ACP SDK 1.4.0 静默丢弃缺数组字段的声明**。安装版 `@agentclientprotocol/sdk@1.4.0` 的 `zMcpServerStdio` 要求 `name/command/args/env` 全部存在，HTTP 形态要求 `headers` 数组；智灵旧 `normalizeMcpServers()` 按「缺省字段省略」构造 payload（无 `args` 时省略、无 `env/headers` 时省略），zod 入站解析失败后该条 server 被静默丢弃，且不向上游报显式配置错误。临时插桩证据：旧 payload `newSession mcp=0 keys=cwd,mcpServers`；仅补 `env:[]` 后 `newSession mcp=1` → `mount CALLED n=1` → `plugin start zhijue stdio` → `[zhijue-mcp] stdio ready` → `plugin OK zhijue`。
- **决定一**：`src/mcp.ts` 的线缆类型改为必填数组，stdio 恒输出 `{name,command,args:string[],env:{name,value}[]}`，HTTP 恒输出 `{name,type:"http",url,headers:[]}`；保留 stdio **不带 `type`**——冻结底座 `resolveMcpConfigs` 只认缺省 type 或 `type:"http"`，显式 `type:"stdio"` 会被判为不支持。`test/mcp-servers.test.ts` 从「缺省省略」契约改为 D50「空数组显式存在」契约，并继续锁定对象/数组 env、相对 command 绝对化、协议限制与 ACP 透传。
- **真因二：prompt-contract fail-closed 拒绝未登记的 `mcp-resource-servers` 段**。数组修复后 MCP server 已拉起，但真实会话返回 `turn failed: zhixu-prompt-contract: unregistered prompt section "mcp-resource-servers"; register it in PROMPT_OWNERSHIP and SECTION_KEY_MAP`。该段由 `@deepseek-ai/dsh-mcp-resources` 注入，正文只列已连接资源 server 名与 `list_mcp_resources/read_mcp_resource` 提示（真机文本约数百字符）；智序自研契约要求所有固定前缀 section 必须有所有权键与预算。
- **决定二**：在智序权威源 `T:\mostidea\zhixu-harness\zhixu\prompt-contract\src\index.ts`（本地提交 `023d129b`，按授权仅本地不推）与智灵仓内运行时副本 `zhixu/prompt-contract/` 同步登记 `runtime.mcp-resource-servers`（owner `runtime`、priority 47、trust `application-state`、cacheClass `volatile`、tokenBudget 256、不可用户覆盖），并在 `SECTION_KEY_MAP` 精确映射 `mcp-resource-servers`；测试先复现红灯（未登记抛错），再补真实形态 token 预算与 `'M'.repeat(1100)` 超预算失败用例。该段是运行时应用状态而非模型指令，预算按实测小文本给 256，不调高全局 10k 红线。
- **部署边界**：`scripts/sync-installed.ps1 -GatewayOnly` 只镜像智灵主树 `src/web/docs/scripts` 与根运行文件，**不镜像 `zhixu/` runtime 包**；本次安装版 `T:\zhixu-ling\app\zhixu\node_modules\.pnpm\@zhixu+prompt-contract@file_*\...\src\index.ts` 采用外科替换（原文件移至 `T:\zhijue-studio\installed-prompt-contract-index.pre-d50.ts`），网关重启后生效。正式 runtime 制品由智灵仓 `zhixu/` 源重建时会携带此修复；D43 的网关 restart 在本次再次出现「旧 pid 端口释放但进程僵死、30 秒健康超时」，用「强杀残留 node + 桌面壳 → WMI `Win32_Process.Create` 启动 exe → 轮询 /health」恢复（新 health pid 30332）。该重启可靠性问题先记录，不在 D50 扩改。
- **真机验证**：认证 WS 探针以 `T:\zhijue-studio` 为 workspace 创建真实会话并要求直接调用 `zhijue_validate`。上游 zstd 会话证据：`request/header.tools` 共 20 个，其中 5 个为 `mcp__zhijue__zhijue_guide/job/preview/render/validate`；模型 reasoning 明确选择 `mcp__zhijue__zhijue_validate`，`tool/call` 入参为示例 `script.json`，`tool/result` 返回 `ok:true、errors:[]、warnings:[]、scenes` 计划；最终助手回复 `M4_TOOL_OK ok=true scenes=4`，WS verdict `reason=end_turn`。首轮 `usage.inputTokens=5190`、`outputTokens=105`，第二轮命中缓存 `cacheReadTokens=5248`；该数值是含用户提示/动态上下文/全部工具 schema 的完整请求口径，低于固定提示 10k 红线。证据：`T:\zhijue-studio\m4-e2e-verdict.json`、`m4-session-evidence.txt` 与最新 `session.v4.jsonl.zstd`。
- **测试**：智灵 `npm run typecheck` 0 错、`npm test` **299/299**；智序 `node --test zhixu/prompt-contract/test/prompt-contract.test.mjs` **27/27**、`pnpm run check:zhixu` **7/7 PASS**（含真 ACP 装配、上游补丁 Vitest、verify、双 typecheck）、`pnpm run test:zhixu` **125/125**、`node --test zhixu/cli/test/assembly-e2e.test.mjs` **4/4**。
- **未做/后续**：未在智灵对话内验收 `zhijue_preview`/`zhijue_render` 出片、作业轮询、产物画廊或审批细化（M4.2）；未把智觉依赖安装进 `capabilities/zhijue/` 公开快照，也未改用户 config 指向公开快照（当前指向私有开发主树）；未修 `mcp-server.mjs` 的 `SERVER_VERSION=0.2.0` 与「5 类场景」等小债；未重建/发布 NSIS runtime。后续若工具描述增长触发 `tool schemas exceed token budget`，优先精简智觉 MCP description/schema，不得上调预算。

---

## D51 左侧「能力」标签：成品级只读能力中心 + MCP 本机探测（2026-12-30）

> **状态：生效**（截至 2026-12-30）；起因是用户问「目前智灵有几个增量能力包？要不要在左边弄一个标签」，并在范围选择中回复「我觉得要做就做好一点」。结论：做**成品级只读能力中心**（真实 WS 数据 + 真实 MCP 探测 + 完整视觉/状态/动效），界面增删 MCP 配置的完整版管理另立后续。

- **概念先对齐**：「能力包」在本系统有三层，不能在 UI 上混成一个插件库：① 智序内置 **7 个按需能力包**（`use_capability` 加载的 web/skills/browser/subagents/repo-survey/everything/local-model，随 runtime 发布、代码内置、非用户可安装）；② 经 D48 插槽接入的 **MCP server**（标准协议、独立进程、可由第三方编写，当前仅智觉 1 个，最接近「插件」）；③ 智灵 `src/features/` 的 4 个产品特性（位置/智者/自判/策略影子，属壳功能而非给模型的能力）。UI 采用「内置能力 + 插件·MCP」两组，第三层不进本标签。
- **备选**：① 纯静态导览页（零 WS、最快，但清单会漂移、MCP 状态全靠手写，不符合「做好一点」）；② 只读能力中心 + 真实探测（**选定**）：目录集中在 `src/capabilities.ts`，id 与智序注册表测试对齐，MCP 状态由网关真实握手获得；③ 完整管理台（界面增删/停用 MCP、能力用户开关）——涉及写 `config.json`、重启会话使声明生效、env 凭据表单与审批/安全边界，且能力加载本就是模型按任务自动决策、没有用户级持久开关，强做开关会变成假控件；拆为 D52 候选。
- **决定**：新增左栏第 4 个核心标签「能力」（`#tab-capabilities`/`#pane-capabilities`，与既有 `setSidebarTab`/featureTabs 机制共存）。后端：`src/capabilities.ts` 维护 7 包的产品文案（中文名/单字 glyph/一句话/风险/示例）与已知 MCP server 的产品化元数据（当前仅 `zhijue`），`buildCapabilitiesStatus()` 输出脱敏视图；`src/mcp-probe.ts` 用零依赖最小 JSON-RPC over stdio 完成 `initialize → notifications/initialized → tools/list`（换行分帧、8s 超时、最多 100 工具、退出即 kill、错误归一不抛）；WS 新增 `capabilities.status`（纯读缓存视图）与 `capabilities.probe`（按 server 名缓存 + inflight 去重，并发探测）。前端：骨架 shimmer → 两组卡片 stagger 入场；内置卡展示徽标/风险/工具数/可点示例/展开工具名；MCP 卡展示状态灯（未探测/脉冲探测中/绿色工具数/红色失败原因）、紧凑启动目标（完整命令在 `title`）、示例与探测工具 chips；示例点击**只填入 composer 并聚焦，不自动发送**（避免误触发真实计费/长任务）；展开状态在重渲染后恢复；支持 `prefers-reduced-motion`；全程 DOM API/textContent。
- **安全边界**：MCP 声明与 `config.json` 同级信任（D48 已确立）；探测是网关主动 spawn 已配置命令，env 合并 `process.env` 与声明 env，但 `env/headers` 的**值只用于子进程环境，绝不进入 WS 响应或前端 DOM**（测试用 `zz-cap-secret`/`super-secret-value` 双断言）。探测只证明「此刻可握手、可枚举工具」，不证明工具业务调用成功；http transport 本期不探测（返回 `unsupported` 中性态）。
- **验证**：`npm run typecheck` 0 错；新增 `test/capabilities.test.ts` 4 例（目录↔`zhixu/capabilities` 注册表 id/顺序漂移守卫、视图脱敏、假 stdio server 探测成功/坏命令 error、真实 WS status+probe）与 `test/web-ui.test.ts` 1 例（jsdom 真实页面：7+1 卡片、示例填入、自动探测到 2 工具、展开 chips、密钥不入 DOM、刷新按钮恢复）；全量 `npm test` **304/304 pass / 0 fail**。
- **交付与边界**：CHANGELOG `[Unreleased]·新增`、本决策、MAP 头部增量/§8（两新模块）/§9（能力标签 UI）/§11（两 WS 方法）/§14（新测试与 304 基线）同一提交；sync-installed 同步 `web/src` 后真机网关需重启加载新 WS 方法与前端；安装版当前 config 的智觉 server 在真机标签中应显示「连接正常 · 5 个工具」（探测直连 `T:\mostidea\zhixu-vision\src\mcp-server.mjs`，不经过 ACP/模型，不耗 token）。未做：MCP 增删/停用 UI、http 探测、能力包用户开关、探测结果定时自动刷新（当前仅进标签自动一次 + 手动按钮）。

---

## D52 能力中心 × 智者双向联动：能力卡带上下文进智者，成稿注入能力清单（2026-12-30）

> **状态：部分修订**（D53 已取消自动发送示例，改填可编辑草稿；保留智者整理与用户确认后转交主会话。以下是 D52 原始设计。）

- **现状判断（不重复造轮子）**：智者特性（`web/features/sage.js` + `src/features/sage`）本就实现了用户描述的后半段闭环——智者 tab 多轮澄清（`sage.send` 走本机 Ollama `qwen3.5:4b`）→「整理成最终提示词」（`sage.compile`，多轮才调模型、单轮原话直通）→ 可编辑成稿 →「发送给智心」（`sage.sendToZhixin` 新建智灵主会话并 `sessions.prompt`，前端 `ui.openSession` 跳回会话）。生产 `sage.status` 实测 available=true。真正缺口是前半段：① 能力标签与智者是两个孤立 tab，看到能力后无法带上下文进入澄清；② 智者的系统提示没有能力清单，成稿不会点名该用的能力/工具。
- **备选**：① 只做入口串联（快，但智者仍不知道能力边界，联动精度差）；② **双向联动（选定）**：能力→智者的上下文交接 + 智者 chat/compile 双向感知能力清单；③ 完整管理台（MCP 增删/凭据/重启生效/审批，安全面大，顺延 D53）。另评估过把 seed 作为 `sage.start` 新参数（改 WS 协议与后端），最终选**前端编排复用 `sage.start`+`sage.send`**：零协议变更、后端只加只读 brief 注入，回归面最小。
- **决定 A（能力→智者，松耦合桥）**：核心 `window.ZhixuLingUI` 新增 `sageHandoffHandler` 槽与 `registerSageHandoff(handler)`/`handoffToSage(seed)`（handler 抛错归一 `{ok:false}`，不炸点击）；`sage.js` 加载时注册异步 handler：点 `#tab-sage` 切 tab → 必要时 `refreshStatus` → 模型可用则 `resetToIdle()`（每次交接开干净澄清会话，不串旧话题，历史仍可查）→ 置 `pendingSeed` → `startChat()`，在其成功分支把 seed 写入 `#sage-input` 并 `void sendMessage()`（复用乐观渲染/错误回滚）；模型不可用则暂存 `pendingSeed` + toast，用户手动开开关后由同一成功分支补发。能力侧每张卡（7 内置 + MCP）在示例后加全宽 `.cap-sage-btn`「✦ 找智者打磨」，`buildCapSeed(cap)` 生成自包含 seed（能力名/边界/首个示例/请求澄清与成稿要求；语气保证即使走「单轮 compile 原话直通」发给智灵也仍是合理需求）。**无 sage 桥**（特性脚本未加载/公开裁剪树）时核心 `capHandoffToSage` 降级为 `capFillComposer(seed)` + toast，不丢输入。
- **决定 B（智者→能力，动态第二段 system）**：`src/capabilities.ts` 新增 `buildCapabilityBrief(enabledMcpNames?)`：7 个内置能力 `中文名（id）：一句话边界` + 已配置 MCP 插件段（`MCP_SERVER_CATALOG` 新增 `tools` 字段登记智觉 5 个已验证工具名），并按 `ctx.config.mcpServers.map(name)` 过滤（未配置的已知插件不推荐）。`sage.send` 与多轮 `sage.compile` 的 Ollama `messages` 在静态 `SAGE_SYSTEM_PROMPT`/`SAGE_COMPILE_SYSTEM_PROMPT` 之后插入**第二条 `role:'system'` 动态清单**，而非拼接进常量——保持提示词契约常量与既有测试 `messages[0].content === SAGE_*_PROMPT` 精确不变，动态能力上下文独立成段（与智序「稳定前缀 + 易变上下文」治理同向）。brief 明确要求「可点明建议工具但不要编造清单外工具」；不增加智灵固定提示底噪（该清单只发给本机 Ollama，不进智灵/云端请求）。
- **验证**：`npm run typecheck` 0 错；全量 `npm test` **306/306**。新增/增强：`capabilities.test.ts` +1（brief 含 7 能力与智觉 5 工具、`[]` 与异名过滤）；`web-ui-sage.test.ts` +1 真实 jsdom 联动 E2E（注入假 `sageFetch` 捕获请求体：点第 8 张卡即智觉的 handoff → 断言自动切到 `pane-sage`、seed 渲染、智者回复渲染、chat 请求 `messages[1]` 含 `zhijue_validate`、末条 user 为 seed）；`sage.test.ts` 既有 chat/多轮 compile 两用例补 `messages[1]` brief 断言；`web-ui.test.ts` 能力用例补 8 个 `.cap-sage-btn`、桥类型与无桥降级填 composer。
- **边界/后续**：本轮不验证真实 qwen3.5:4b 对长 seed 的实际澄清质量（单测用假 Ollama；真机浏览器做一次冒烟即可，模型输出质量属模型侧）；不改「发送给智心」旧文案（产品身份文本，更名「智灵」需另行登记）；MCP 可视化管理顺延 D54；handoff 不自动点「整理/发送给智心」——保留用户在智者里多轮澄清与可编辑成稿的控制权（用户诉求是「先聊清楚再发」，自动直达会跳过澄清）。

---

## D53 能力中心从「引导层」收敛为「元层注册表」：删场景示例与自动剧本，保留必要元层引导（2026-12-30）

> **状态：生效**（截至 2026-12-30）；用户在 D51/D52 真机体验后提出「应该是元层面，而不是实际场景，现在这几个更像是引导，剥夺了用户的自主探索权」，在尺度选择中进一步明确「删大部分引导，必要的元层面引导还是需要」。

- **问题与判据**：D51 以「新手友好产品卡」范式给 7 个内置包与智觉加了场景示例 chips（点击填 prompt），D52 又让「找智者打磨」自动携带含首个示例的 seed、自动建澄清会话并自动发送带导演指令的文本。用户（产品作者/高级用户）判定这些 preset 把能力窄化成几条被设计好的任务路径，剥夺自主组合与探索；智觉 tagline 的内部工序枚举（「脚本契约校验、配音字幕、代码画面…」）也造成「它是不是搞文本的」误解。这与 AGENTS「界面不铺解释性文字、能靠工具/文档按需读的不进常驻、提示只写模型不被告知就会出错的边界」一致。
- **三层分类（本决策核心判据）**：能力 UI 内容分为 ① **元信息**——是什么类原语、id、工具/参数契约、来源（内置/MCP）、权限风险、实时探测状态、传输目标：保留并强化；② **必要的元层引导**——建立正确心智模型的最小说明（「这些是智能体可调用的原语，不是待逐个点击的功能」、状态灯/风险级含义、空态配置位置、把能力契约带入智者的可编辑草稿）：保留；③ **任务/场景引导**——示例话术、预设使用场景、自动发送的流程剧本、替用户写好的目标：删除或降级为用户主动触发。
- **决定**：
  1. 数据层 `src/capabilities.ts` 删除 `examples` 字段（7 内置 + MCP catalog + `McpCapabilityView`）及前端 `.cap-examples/.cap-example*` 渲染与 CSS；智觉 tagline 重写为**本体定义**（视听内容生产层 L0–L5：中立工程契约描述脚本/旁白/画面/字幕，确定性时间轴、配音字幕与质量门，经 MCP 暴露 guide/validate/preview/render/job 原语），不再枚举内部工序或场景；MCP 视图新增契约层 `tools` 名（来自目录，不依赖探测成功）。
  2. 面板顶部提示由「点示例即可填入输入框」改为元说明「智能体可调用的能力原语 · 展开查看工具与契约」。
  3. 智者联动**去剧本化**：`buildCapSeed()`（能力名+边界+首个示例+「请先提问/整理后发智灵」导演指令且自动发送）替换为 `buildCapContextDraft()`——只含 `【能力上下文】标题（id/mcp:name）`、本体定义、`可用工具：…` 与一个空的 `我的目标：` 槽；sage handoff handler 改为：切到智者 tab → 必要时本地 `startChat()`（`sage.start` 只建档与开场白，不调用 Ollama）→ 把草稿写入 `#sage-input` 并聚焦，**不自动发送**；已有澄清会话时追加草稿、保留用户已输入内容；模型不可用则暂存 `pendingDraft`，待手动开开关、`startChat` 成功后填入（同样不发送）。按钮文案「✦ 找智者打磨」→「✦ 在智者中讨论」，title 注明「整理成可编辑草稿带入智者，不会自动发送」；无 sage 桥（特性未加载/裁剪树）时核心侧仍降级为把草稿填入主 composer。
  4. **保留**：卡片本体定义/来源与风险徽标/MCP 状态灯/展开工具 chips/重新探测等中性动作；D52 的 `buildCapabilityBrief()`（发给本机模型的元层能力清单，属契约上下文而非给用户的场景引导）；D52 的 Markdown 富文本渲染修复。
- **边界/后续**：不删除「在智者中讨论」入口本身（能力×智者连接是 D52 用户明确诉求），只改变注入内容（元契约而非任务假设）与发送时机（用户决定）。本轮**不做**工具 JSON schema 浏览器、`zhijue_guide` 契约全文页（元层强化后续候选）；MCP 可视化增删/停用管理顺延 **D54**。
- **验证**：TDD 改写既有断言（用例总数不变）：`capabilities.test.ts` 删 examples 完整性断言、加 `view.tools` 契约名断言；`web-ui.test.ts` 断言 `.cap-example` 数量为 0、面板含「能力原语」元说明、无桥降级填入的是匹配 `【能力上下文】联网查阅（web）…可用工具：web_fetch` 的草稿；`web-ui-sage.test.ts` 原 D52 自动发送 E2E 改写为草稿契约——点击智觉卡讨论按钮后只切 tab、`sage-input` 含元上下文与结尾空 `我的目标：`、`chatBodies===0` 且消息区无草稿气泡；用户补「做一条 30 秒讲解片」手动点发送后，末条 user 为编辑后的完整草稿、`messages[1]` 能力清单含 `zhijue_validate`、假回复正常渲染。`npm run typecheck` 0 错、全量 **307/307**。
- **沉淀为默认产品原则**：智灵后续界面默认「元信息/契约优先；预设场景与自动引导降级为按需、可忽略、不自动注入/自动发送」；确需引导时，只保留建立心智模型所必需的最小元层说明。

---

## D55 工具契约浏览器：可点工具 chip 看 JSON Schema，白名单只读调用 zhijue_guide（2026-12-30）

> **状态：部分修订**（契约浏览仍生效；智觉产品说明优先读静态 `guideText`，不据此断言已调用 MCP。见后文「文案克制修订」。）

- **范围取舍**：做「只读契约检视」，不做「任意 MCP 工具执行台」。① MCP 工具的 `inputSchema` 本就是 `tools/list` 响应的一部分，D51 探测时被丢弃，本轮保留（截断阈值 12k 字符，不可序列化省略）；② 内置 19 个工具的真实 JSON Schema 由智序运行时/DSH 插件在会话装配时持有，智灵仓不复制（复制必然漂移），内置 chip 只展示归属包、风险与本体说明并明确「schema 由运行时持有」；③ `zhijue_guide` 是只读、无副作用的说明书工具，值得在 UI 直接读，但通用 `tools/call` 代理涉及参数表单、审批、计费/渲染副作用，归 D54 的 MCP 管理/安全范畴，本轮以 `MCP_SERVER_CATALOG[server].guideTool` **白名单单工具**收口（当前仅 zhijue 登记）。
- **决定**：后端新增两个 WS 方法（协议类型同步 `protocol.ts`，MAP §11 登记）：`capabilities.toolContract {server?,tool}` 与 `capabilities.toolGuide {server}`；`mcp-probe.ts` 新增 `callMcpReadOnlyTool()`（独立最小 JSON-RPC 客户端，8s 超时、30k 文本截断、isError/error/退出归一）。前端把能力卡 `.cap-tool` 由 span 改为 button，新增 `#cap-contract-overlay` 模态（无 innerHTML；schema 用 `JSON.stringify(_,null,2)` 进 textContent `<pre>`；guide Markdown 走既有安全 `markdownToFragment`；Esc/遮罩/× 关闭、焦点管理、reduced-motion）。未探测/探测失败时 MCP 工具 chip 回退到目录 `tools` 名，点击经 `toolContract` 现探测现取，避免「探测没成功就看不到契约」。
- **安全边界**：`env/headers` 仍不下发；guide 调用的子进程环境与探测同级（合并 config 声明 env），但只发起 catalog 写死的无参只读调用，前端不能传任意工具名/参数；WS 入参 `server/tool` 都必须命中本机 `config.mcpServers` 与探测工具表，否则 `bad_request`。模态渲染的 JSON/Markdown 均为安全 DOM 路径。真机复核追加**展示层产品边界**：第三方 guide 原文可能含创作侧宿主自述，`toProductGuideText()` 只做宿主名/自述句的产品化替换，不删改技术契约中的命令、路径与参数；相对路径 Markdown 链接在浏览器中没有可靠导航目标，代码型标签渲染为 `<code>` 文本而非生成坏链。
- **验证**：TDD——假 MCP 夹具补 `inputSchema` 与按 method 分流的 `tools/call`（`FAKE_GUIDE_CONTENT`，含宿主自述回归串）；`capabilities.test.ts` 7 例（新增 contract/guide 1 例：内置静态契约 `packId=web/inputSchema=null`、MCP schema 命中、未知工具与缺参 `bad_request`、guide 文本与出口中性化、未配置 server 拒绝；既有探测用例补 schema 断言）；`web-ui.test.ts` 能力用例补 chip→schema 弹窗→关闭→相对代码链接渲染→guide→Markdown 弹窗→关闭链路（修过一次真实 bug：核心 `request()` 成功 resolve 的是 `msg.data`、失败 reject，弹窗初版误用 `{ok,data}` 整包形态，jsdom 现场打印定位后改正；真机截图又发现相对代码链接裸露与 guide 宿主名，补红→绿回归）。`npm run typecheck` 0、全量 **309/309**、map/decisions/frontend-hygiene 10/10。
- **后续（未做）**：内置工具实时 schema 检视（需要智序/runtime 暴露只读 schema 查询 RPC，而非智灵复制）；D54 MCP 可视化增删/停用 + 任意工具调用的参数表单/审批/审计；契约弹窗内复制 schema/工具名按钮（本轮未加，避免范围膨胀）。

---

## D56 图片可见性与产物定位：工具图片内联、工作区图片预览、workspace.reveal（2026-12-30）

> **状态：生效**（截至 2026-12-30）；用户在 D55 后反馈「为什么智觉不能直接生图？智灵还是用了 SVG，而且智灵这里不能直接查看图，也没有在文件管理器中打开，体验极差」。先解析真实会话 `2ecbb1ea` 取证，再按真实断点修，不按措辞猜。

- **取证结论（区分「生图能力」与「看图体验」）**：① 该会话里 agent 没有调用智觉 MCP，而是判断「没有 AI 生图模型」后写纯 Node 脚本程序化生成了真实栅格 PNG `T:\DSs\output\starry-sky.png`（1920×1080、约 595 KB），并两次调用 `read_image` 回读自检，持久化事件 `tool_call_update.content` 中确实带 base64 image block——**不是 SVG 交付物**；用户所说「还是用了 SVG」更可能是对「程序化/代码绘图」的泛化印象，或另有会话，但本次可证实的痛点是图片在 UI 不可见。② 智觉（zhixu-vision）的本体是视听生产层：L1 确定性代码画面（SVG/HTML 是中间画面引擎，产物是 PNG 帧/MP4）已可用；「一句话生成写实/插画图片」属于 VISION.md 的 **L2 AI 配图 provider**（未建，需选定 Seedream/豆包图像等适配器、凭据、计费、缓存与失败回退），L3 才是生成式视频；不能把「接一个文生图模型」与「修好查看/打开体验」混为一个改动。
- **三个真实断点与决定**：
  1. **工具结果图片被吞**：前端只 `extractToolText()`，ACP 嵌套形态 `{type:'content',content:{type:'image'}}` 与 MCP 扁平 `{type:'image'}` 都未渲染；且旧逻辑会把 image content 序列化进文本。决定新增纯函数 `extractToolImages()`（兼容两形态、base64 魔数嗅探 png/jpeg/gif/webp、**显式拒绝 `image/svg+xml`**——SVG data URL 可携带脚本，不进入 `<img>` 信任路径；单卡 ≤6 张、单图 base64 ≤14M），`buildBlocks` 合并去重为 `block.images`；含图工具卡默认展开（图片是实质结果而非噪声），缩略图 + `#image-lightbox` 灯箱（Esc capture、遮罩、关闭按钮、焦点、reduced-motion）。
  2. **工作区图片无预览**：`readWorkspaceFile()` 旧逻辑对所有 NUL/高二进制密度文件只回 `{binary:true}`。决定仅对扩展名 ∈ png/jpg/jpeg/gif/webp、size ≤10 MB（与粘贴图片上限一致）的文件**读全量 + 魔数校验**后返回 `image:{mediaType,dataBase64}`；魔数不符（改后缀的脚本/文本）回退原文本/二进制流程；超大图不给 base64，改由 reveal 走系统看图器。CSP 本就允许 `img-src 'self' data:`，无需放宽。
  3. **产物定位无入口**：决定新增 WS `workspace.reveal {sessionId,path}`，复用 `resolveWorkspaceFile()`（工作区边界、符号链接检查、必须是现存文件）与 `revealPathInExplorer()`（`explorer.exe /select,"<abs>"` 单条 verbatim 参数、detached、`windowsVerbatimArguments`；`ZHIXU_LING_NO_SHELL=1` 与非 Windows 返回 `{revealed:false}`，测试不弹窗口）。入口放两处：文件树每个文件行的文件夹 SVG 图标按钮（DOM 创建 SVG，守 frontend-hygiene 的 no-innerHTML）、预览弹窗头部 `#preview-reveal-btn`；均 toast 反馈。没有做任意路径/目录 reveal，避免成为越权启动器。
- **刻意不做（范围控制）**：① 不做助手回复文本中裸 Windows 图片路径的自动 linkify——工具卡图片（`read_image` 等）+ 文件树图片预览 + 两处 reveal 已覆盖本次真实链路；linkify 需要路径归属工作区判定与跨会话解析，另立小项更稳。② 不接 AI 文生图 provider：这是智觉 L2 能力建设（契约字段、Key/计费、内容寻址缓存、失败回退 L1、AI 标识），需用户明确点单，不在体验修复中顺手引入外部付费 API。③ 不改智觉 guide 或模型调度去强制「画图必须走智觉」：一次性单图用确定性脚本零成本且已自检，是合理选择；智觉的价值在带配音字幕/时间轴/QC 的视频与信息视觉生产线。
- **验证**：TDD——`workspace-files.test.ts` +1（真实 1×1 PNG base64 往返一致、伪装 `.png` 文本无 image）；`gateway.test.ts` workspace 用例补 `workspace.read` 图片字段、`workspace.reveal` 成功/抑制/越界 `path_outside_workspace`；`web-ui.test.ts` 文件树用例补行内 reveal toast、`img.preview-image` data URL、弹窗 reveal 按钮、`extractToolImages` 两形态与 SVG 拒绝。typecheck 0、全量 **310/310**、map/decisions/frontend-hygiene 10/10。真机验收另见 Obsidian 同日⑯（历史会话星空图工具卡直接显示、文件树预览与 explorer 定位）。

---

## D57/D58 豆包 AI 生图入智觉 MCP + Markdown 图片路径芯片（2026-12-30）

> **状态：生效**（截至 2026-12-30）；用户在 D56 后追问「豆包 CLI 不是可以直接生图吗」，实测确认本机 `doubao-creative-design` 技能 67s 出图；随后用户纠正定位「有了豆包，智觉定义本身就比较全能」并批准 D57 接入，同时要求把 D56 留下的裸路径 linkify 小补丁「顺手做掉，以后自动做」。

- **定位决策（跨仓权威表述在智觉 `docs/VISION.md` §1 能力总纲与 §3.2，智觉 commit `121cbc0`）**：不再把豆包/Seedream/Seedance 表述为「智觉尚未接入的外部 L2/L3」。智觉 = 契约/导演/编排/QC/归档层 ＋ 自研确定性 L1 车间 ＋ **豆包 CLI 这一已登录、已验证的全模态云端生成层**（创意设计生图、Seedance 视频、SeedMusic 音乐、MediaKit 后期）。L0–L5 是供应商可替换的架构位；本轮完成的是「契约内化」第一步（`zhijue_image`），视频/音乐适配器按同一模式后续铺开。
- **D57 实现（主体在智觉仓 `T:\mostidea\zhixu-vision`，本地仓无远端）**：新增 `src/providers/doubao-cli.mjs`：默认用 `process.execPath` 直跑 `T:\tools\npm-global\node_modules\@bytedance\doubao-cli\scripts\run.cjs`（避开 spawn `.cmd` 的 CVE 转义/shell 注入面；`DOUBAO_CLI_JS` 可覆盖），参数固定为 `-p <buildImagePrompt> -C <dir> --output-format json --permission-mode always_allow`；`parseDoubaoResult()` 从混杂 `[cli-chat]` 日志的 stdout 按 `{"type":"result"` 行提取并解析，`is_error`/缺 result 行/超时（200s 可配）/产物缺失/小于 2KB/坏扩展名全部归一为中文 Error；成功后读盘魔数嗅探 mime 并返回 `base64`。`runner` 可注入使 8 个单测完全离线（假 runner 写假 PNG）。`bin/zhijue.mjs image` 暴露 CLI（`parseImageCliArgs` 支持分词 prompt/`--out`/`--timeout`/`--help`，缺参 exit 1）。`src/mcp-server.mjs` 工具 5→6：`zhijue_image` 调 `generateImage`，返回 `[text(元数据), {type:'image',data:base64,mimeType}]`——image block 与 D56 智灵 `extractToolImages()` 契约天然对接，未来智灵会话经 ACP 调 `mcp__zhijue__zhijue_image` 时图片可直接内联显示。
- **智灵侧收敛（本仓）**：`MCP_SERVER_CATALOG.zhijue.tools` 同步为 6 项（加 `zhijue_image`），`capabilities.test.ts` 三处断言（脱敏 deepEqual、未探测 `mcpToolCount=6`、buildCapabilityBrief 工具循环）同步；智灵不直接调豆包、不新增 WS（生图是智觉 MCP 工具，经既有 ACP/MCP 通道），因此智灵用例数不变 **310**。`zhijue_image` 不进 D55 的 `capabilities.toolGuide` 只读白名单（它是有云端额度消耗的生成工具，不是无参说明书；未来通用工具审批/参数表单仍归 D54 范畴）。
- **D58 路径芯片（D56 遗留补丁，同一交付批次）**：识别器刻意只把「inline code 整体是本地图片路径」的 token 芯片化（真实 agent 产物路径都在反引号内；避免对叙述文本里的盘符/扩展名做高误伤正则），排除 `http(s)://`；芯片保留原始路径于 `data-image-path`，文件名用 `textContent`。点击路径归属判定在前端 `openImagePathChip()`：依赖当前渲染会话 `state.currentId` 与 `currentWorkspace()`，绝对路径按 Windows 大小写不敏感做根前缀相对化后复用 D56 `openPreview`（后端边界/魔数/大小校验不变）；无法归属当前工作区时走新 WS **`localFile.revealImage`** 兜底——服务端重新做严格校验（盘符绝对路径、`extname` 图片白名单拒 `x.png.exe` 双扩展、`statSync` 存在且为文件、≤10MB），通过后只 `revealPathInExplorer`（资源管理器选中），**不回读文件内容、不 Start-Process 关联程序**，把「页面传入任意路径」的能力限制在最低风险的定位动作。
- **验证**：智觉 `npm test` **71/71**（原 62 + doubao-provider 8 + mcp-server 新增 zhijue_image 缺参用例 1；工具列表契约更新为 6 个排序名）；智灵 typecheck 0、`npm test` **310/310**（D58/D57 均扩展既有 test 函数，未增用例数）、map/decisions/frontend-hygiene 门禁全过。真机证据：D57 适配器的真实豆包端到端由 CLI/MCP 手动集成验收（见交付汇报与 Obsidian ⑲），D58 由 jsdom 点击链路 + 真机浏览器验收。
- **后续（未做）**：视频 `seedance-25`/音乐 `seed-music-doubao` 适配器与 `zhijue_video`/`zhijue_music` 工具；`scene.asset/background/music` 契约字段让 AI 素材进入 project 时间轴与 REV 归档；助手回复裸路径在非 code 文本中的识别（当前覆盖 code 形态）；D54 通用 MCP 工具审批/额度确认/参数表单（`zhijue_image` 经智灵会话调用时的产品化触发边界）。

### D59 命名收敛：智觉展示名去掉「视频生产」后缀（2026-12-30，用户指令）

> **状态：生效**（实现范围见下文；验证数字仅指该批次。）

- **决定**：`MCP_SERVER_CATALOG.zhijue.displayName` 固定为 `智觉`（原为 `智觉 · 视频生产`）；对外门面首句的「AI 视频生产层」改为「AI 视听内容生产层」（智灵快照 README 与智觉开源模板同步）。
- **理由（用户原话）**：「这个视频生产去掉」「就是已经全能了，视频生产就多余写出来了」。D57 后豆包技能矩阵（生图/视频/音乐/后期）+ 自研确定性视频流水线已构成覆盖视觉听觉的完整能力，展示名再窄化为「视频生产」既多余又与「全能视听层」的产品定义冲突。定位信息不丢失：卡片 tagline、`zhijue_guide` 说明书、智觉 `docs/VISION.md` §1/§3.2 承担完整边界；displayName 只做短标签。
- **边界（不做什么）**：不删除任何视频/渲染/配音能力与 `zhijue_render/job` 工具；不改 eval 基线夹具（`a1-unsourced-claims.json` 等历史评测输入里的旧措辞是被测数据）；不改写历史 CHANGELOG/Obsidian 记录；tagline 中「生产讲解视频」等事实描述保留。所有出现点由 catalog 单一数据源驱动（卡片标题、说明书弹窗、sage handoff 种子、brief），web 无硬编码，故无前端逻辑改动。

### D60 统一媒体层：签名 loopback 流式端点 + 音视频芯片/播放器（2026-12-30，全模态路线图 D60）

> **状态：生效**（实现范围见下文；验证数字仅指该批次。）

- **背景**：路线图（Obsidian《2026-12-30 全模态Agent路线图-D60起.md》）把 D60 定为首个里程碑——D56 只解决了图片可见，音频/视频在文件树仍是「二进制不支持预览」，D61 音乐工具与 D62/D63 语音回路都需要浏览器原生 `<audio>/<video>` 承载。
- **关键取舍：为什么新增 HTTP 媒体端点而不是复用 WS/base64 或 `workspace.read`**：① 音视频可达数十~数百 MB，base64 经 WS 会放大 ~33% 并撑爆消息/事件/内存（D56 图片 10MB 上限是受限特例）；② 浏览器 `<audio>/<video>` 拖拽进度依赖 HTTP `Range`（206 + `Content-Range`），WS 无法表达；③ 因此新增同端口 HTTP 路由 `GET /local-media` 做文件流式输出，控制面（签名）仍走已鉴权 WS `media.sign`。
- **安全模型（不引入任意文件读取）**：令牌由 WS 鉴权会话在 `resolveWorkspaceFile()` 工作区边界 + 存在性 + `mediaPreviewKind` 扩展名白名单通过后签发；`MediaTokenVault` 存内存 Map，24 字节 `randomBytes` 不可猜、**绑定单个绝对路径**（令牌不能换文件）、TTL 2h、过期惰性删除、网关重启即失效；HTTP 侧复用既有 `requestAllowed` 的 loopback Host 白名单（防 DNS rebinding），再校验令牌 + MIME 白名单，响应 `X-Content-Type-Options: nosniff`/`Cache-Control: no-store`。工作区外的媒体路径芯片不做流式读取，只走 `localFile.revealMedia` 在资源管理器定位（与 D58 图片同口径）。
- **`workspace.read` 媒体判定顺序**：音视频扩展名**优先**于 `looksBinary`——测试夹具/真实媒体头可能缺少 NUL 字节密度，按字节启发式会误判为文本；媒体文件本就不应进文本编辑器，故扩展名白名单命中即返回 `{binary:true, media:{kind}}` 且不读全量到响应。
- **前端形态**：路径芯片复用 D58 图片芯片的 `localPathShape` 路径形态校验，新增 `.md-media-path`（音=绿/视=紫徽章）；预览弹窗复用 `#preview-layer`，`mountSignedMedia()` 统一挂载带签名 URL 的原生播放器（autoplay、controls、nodownload），并以 `previewToken` 防止快速切换时旧请求覆盖；工具结果侧 `extractToolAudios/Videos` 兼容 MCP 扁平与 ACP 嵌套两种 content block，为 D61 `zhijue_music` 返回 `{type:'audio'}` 预埋渲染（当前无真实音频工具，jsdom 用构造 block 覆盖）。
- **不做什么**：不做媒体转码/缩略图/波形（播放原文件即可，浏览器不支持的 mkv/flac 等格式留给系统播放器/reveal）；不做媒体库/播放列表/弹幕；不把媒体字节写进 events.jsonl、SQLite 或 git；不做云端媒体鉴权（纯本机单用户）。
- **验证**：gateway 用例覆盖 200 全量字节一致、206 区间/suffix、坏令牌 403、非媒体/越界拒绝、revealMedia 白名单；web-ui 用例覆盖提取器、芯片→签名播放器、文件树媒体分支；typecheck 0、310/310、门禁 10/10。真机播放证据在部署后用本机真实 mp3/mp4 浏览器验收（jsdom 不验证解码/发声）。

### D61 SeedMusic 入智觉 MCP：T2M 最小适配器与真实容器回退（2026-12-30，全模态路线图 D61）

> **状态：生效**（实现范围见下文；验证数字仅指该批次。）

- **用户授权与账号前提**：路线图 D1–D3 获「我全都同意，我这个账号是订阅账号」批准；D61 音乐/视频沿用当前已登录豆包订阅账号，先做单次最小 spike 记录真实配额/门槛，不编造订阅档位、价格或额度。
- **范围收敛**：本轮只内化 `seed-music-doubao` 的 **text_to_music（T2M）** 路由：`prompt` 必填，`lyrics` ≤2000 字且未提供时不传，`duration` 仅在明确单一时长时传；不做 `audio_to_music` 改编、`voice_clone` 选声/克隆、参考音频 URL、歌曲搜索或播放。后三者需要额外资源/音色契约，留待真实需求。
- **跨仓实现边界**：主体在智觉仓 `T:\mostidea\zhixu-vision`（本地仓无远端，按授权本地 commit）：新增 `src/providers/doubao-music.mjs` 与 `zhijue music` CLI，MCP 工具 6→7 为 `zhijue_music`，返回文本元数据 + `{type:'audio',data:base64,mimeType}` block；智灵仓只同步 `MCP_SERVER_CATALOG.zhijue.tools` 与 capabilities 断言，不直接调豆包、不新增 WS/UI——D60 的 `extractToolAudios` 与 `.tool-audios audio` 已承接播放。
- **真机契约修正（不把供应商行为写成理想契约）**：首次通用「科技感片头」spike 被 SeedMusic 版权/相似度检查拦截，工具明确提示不要重试同一请求；该次未触发订阅/专业版/付费墙。第二次改用显著具体的原创「芯片芭蕾」三拍子、五声音阶、8-bit 木琴等描述，约 128s 成功：**18.000s、AAC LC 44.1kHz 立体声、192kb/s、437,714B M4A**。关键坑：即使提示词给的是 `.mp3` 目标路径，豆包 agent 仍按真实容器保存为同主文件名 `.m4a`；因此适配器不能强制要求精确 `.mp3` 存在，也不能把 M4A 字节改后缀冒充 `audio/mpeg`。`resolveGeneratedAudio()` 限定同目录、同主文件名、音频扩展白名单、本轮 mtime 窗口与魔数嗅探，返回实际 `audioPath`/`audio/mp4`；这不是任意目录扫描器。
- **安全/成本边界**：`zhijue_music` 与 `zhijue_image` 同为有云端额度消耗的生成工具，不进 `capabilities.toolGuide` 的无参只读白名单；D54 仍负责通用 MCP 工具审批、参数表单与额度确认。适配器不保存豆包凭据/CDN 签名到仓库；音乐产物默认由调用方指定到项目 out/会话工作区，正式 REV 归档仍走 E 盘规范。
- **验证**：智觉离线测试 **79/79**（新增音乐 provider 7 个顶层用例并扩展 MCP 七工具契约/缺参冲突用例），真机 ffmpeg 探测与 D60 播放器验证 M4A；智灵 typecheck 0、全量 310/310、文档/卫生门禁 10/10，catalog 为 7 工具。真实经智灵会话调用 `mcp__zhijue__zhijue_music` 的审批/工具卡链路留待 D54 或下一次会话狗食；本轮 MCP server 协议由 stdio 测试直接覆盖。

### 文案克制修订：产品说明书不等于 agent 导演契约（2026-12-30，用户反馈）

- **触发**：用户指出「还是有些文案不适合直接放出来，我感觉有点多余……比如那个智觉的说明书，其他地方可能还有，希望以后尽量不要给过度声明」。取证确认 D55 后「说明书」按钮把智觉 `skills/zhijue-director/SKILL.md` 全文（实测 WS 文本约 5.6k 字符：内部绝对路径、CLI 命令、L0–L5 分层、工艺红线、时长标定模型、REV 归档、MCP SDK 调用坑、开发提交史）直接渲染给产品用户；能力卡 tagline 与弹窗元说明也有同类自我声明。
- **决定：受众分层**。`zhijue_guide` 继续作为 **agent/导演契约** 保持完整；智灵产品界面的「说明书」改用 `MCP_SERVER_CATALOG.zhijue.guideText` 短文本（是什么、四类产物、文件去向、云端账号事实），`capabilities.toolGuide` 对该已知产品直接返回 catalog 文案且不再 spawn MCP 只读调用。未来其他 MCP server 未提供产品文案时，才走 `guideTool` + `toProductGuideText()` 的最小中性化兜底；不把第三方/创作侧全文默认当用户说明书。
- **文案筛子（后续默认遵守）**：用户可见文案只保留①完成任务所需状态/操作/错误，②理解能力边界与产物去向所必需的元信息，③成本/权限/不可逆动作的明确提示；删除内部架构名、路径、命令、开发流程/历史、自我标榜的「强大/全能/完整契约」、重复解释控件显而易见行为的句子和免责腔。技术 Schema/工具名保留在点开的契约浏览器中，但不占据卡片、按钮和说明书正文；悬停 title 可承载低频技术细节。
- **同批收敛**：智觉 tagline 压成一句用户可懂的能力枚举；删除能力工具栏口号；说明书按钮去工具名、弹窗去 badge/调用来源/计费声明；内置工具 Schema 空态与媒体预览头部提示缩短。智觉仓 `skills/zhijue-director/SKILL.md` §6 同步消除「5 工具/未注册」漂移，改为当前 7 工具与受众分层原则（该文件仍主要服务导演 agent）。
- **验证**：TDD 更新 capabilities/web-ui 断言并新增 `toProductGuideText` 单测；typecheck 0、全量 **311/311**、map/decisions/frontend-hygiene **10/10**；真机浏览器复核说明书弹窗与能力卡。

### 计费正确性：缓存写入 TTL 分档与旁路云调用入账（2026-12-30，用户批准成本优化 P0）

- **问题**：五家厂商缓存写入规则不同——Kimi K3 系列按 5m/1h 两档计费（5m=1×输入价、1h=2×输入价，官方上下文缓存文档），且 Chat Completions 只在响应头 `Msh-Usage-Cache-Write-Tokens-5m/1h` 给出拆分；MiniMax-M2.7 系列 Anthropic 主动缓存写入 1.25×（2.625 元）；DeepSeek/GLM/hy4/MiniMax M3·M4 被动缓存无写入费。原 `usage.ts` 把全部 `cacheWriteTokens` 当未命中输入计，遇到 Kimi 1h 与 MiniMax 主动写会少算；对话沉淀与知识库问答的云端生成调 `/chat/completions` 却不记入 `UsageLedger`，造成“今日耗费/命中率”漏账。
- **决定**：账本与计价采用**可拆分的供应商口径**而不是把写入混进未命中：`PriceBand` 可选 `cacheWrite5m`/`cacheWrite1h`/`cacheStorage`（后两项缺失时 1h 写入返回 null 不猜价；`cacheStorageTokens` 仅预留，GLM 当前限时免费且无逐请求字段）；`UsageSample`/账本条目可选 `cacheWrite5mTokens`/`cacheWrite1hTokens`/`reasoningTokens`/`source`（`session`|`distill`|`ask`，缺省按 session，旧记录按 `cacheWriteTokens - cacheWrite1hTokens` 兼容为 5m）；`usageFromOpenAiResponse()` 统一 OpenAI 兼容旁路响应口径（DeepSeek `prompt_cache_hit_tokens`、`prompt_tokens_details.cached_tokens/cache_write_tokens`，`inputTokens=prompt-hit-write`）。`distill`/`knowledge.ask` 仅云端成功响应带 usage 时入账（`distill:<uuid>`/`ask:<uuid>`），本机 Ollama 不入账；`usage.today`/`session` 提供 `bySource` 来源拆分。
- **验证与边界**：`pricing.json` 补 Kimi K3 四模型 5m/1h 与 MiniMax-M2.7 两项主动写价并更新 note；`usage.test.ts` +3、`zhixu-ext.test.ts`/`distill.test.ts`/`knowledge.test.ts` 更新假响应断言；typecheck 0、全量 **314/314**。未做：自适应 TTL 下发（Kimi 首写锁定、其余厂商不支持，需先做会话 gap/复用统计）、工具输出稳定封顶压缩、缓存看板新面板与 miss 归因、辅助模型/子代理搭配（后续批次）。

### 缓存健康度指标与工具/前缀成本优化（2026-12-30，用户同意续批）

- **智灵指标**：`usage.ts` 新增 `UsageCostBreakdown`/`costBreakdownOf()`/`cacheSavingsOf()`（分项与 `costOf` 同口径；1h 缺价目仍返回 null 不猜价）。`usage-ledger.ts` 把 `hitRate`、`estimatedSavings`（相对全部输入按未命中价基线的净省，可含 1h 写入溢价）、`costSplit` 加到每模型行与总计、today/session 汇总；侧栏 `#model-usage-cache` 一行显示「命中 X% · 净省 ¥Y」，悬停展开读写比、写入摊销、5m/1h TTL 分布、成本拆分，保持无新增常驻解释文字的产品原则。
- **智序同批（`394f7954`，本地提交）**：① Kimi K3.2 Flash 薄覆盖 compat 开启会话中 system 消息与工具追加：先 raw API 探针确认 K3.2 Flash 与 K3.1 Pro 均接受 `{role:'system',tools:[...]}` 并返回 `tool_calls`，再补 `llm-pi-ai` catalog/config 两处 B 类补丁放开这两个开关的配置白名单，使加载能力包走尾部追加、不改写工具表开头（仅对已声明/已实测模型启用，其余路由行为不变）。② `spill-policy maxInlineTokens` 12500→6000：新工具输出超出即由 `spill-local` 落盘并附 locator/retrievalHint，可回读、不改历史前缀；历史实测 p95≈17k 字符，旧阈值几乎不触发。
- **验证与未做**：智灵 typecheck 0、全量 **315/315**、`web-ui.test.ts` 断言摘要行与 TTL 分布；智序 `check:zhixu` 7/7 PASS（1318 Vitest，含 46 项 compat-upgrade）。未做：其余无工具追加能力路由的预声明/降级策略、压缩摘要 purpose 低 effort（需先测各厂商 effort 变更是否破坏前缀缓存）、Kimi 代际级 1h TTL 与 gap 统计、基于前缀指纹的 miss 归因与缓存倒计时。

### 成本优化第三批：raw 探针结论与 deepseek-v4-pro 追加工具（2026-12-30，用户「继续」）

- **探针结论（智灵无行为改动）**：① **压缩摘要低 effort 否决**——DeepSeek Messages 与 Kimi Chat Completions 控制实验（同一长前缀按 high,high,low,low 发送）显示同 effort 命中（第 2 次 cache_read 2688 / cached 2816），改 `output_config.effort` 或 `reasoning_effort` 立刻整段前缀 miss 并在换回后重新命中；摘要请求发生在大上下文时点，改 effort 会丢全前缀缓存并污染下一次请求，净成本为负，不实施。② **Kimi 1h TTL 暂不启用**——`prompt_cache_options: {ttl:'1h'}` raw 探针确认生效（响应头 `msh-usage-cache-write-tokens-1h=1536`、后续同前缀 cached=1536）；但本地遥测 906 次调用相邻调用间隔约 95.5% ≤5m、仅约 3.5% 落在 5–60m，且近两日 Kimi 仅 7 次调用，1h 写入 2× 溢价在短间隔负载下回不了本；账单侧已按响应头拆分计价，未来常用 Kimi 长停顿会话再评估。③ **其余路由会话中追加工具不支持**——`kimi-k2.7-code`、`glm-5.3-flash`、`hy4-flash`、`MiniMax-M3.1-Flash` 的 `{role:'system',tools:[...]}` 与 `tool_addition` 两种形态均被拒或忽略（200 但模型看不到新增工具）；`deepseek-v4-pro` 实测支持（带 `anthropic-beta: mid-conversation-tool-changes-2026-07-01` 返回 `tool_use`），已在智序 `DEFAULT_MODELS` 补 `toolUpdate: 'addition-only'`（智序提交 `3af706ce`，`check:zhixu` 7/7 PASS / 1435 Vitest，B 类补丁登记 `upstream-patches.json` 与 `ZHIXU.md §19.2`），runtime 重建部署至 `T:\zhixu-ling\app\zhixu`（备份 `zhixu.bak-20261230-batch3`），网关重启 pid 33876、`installIntegrity: ok`。④ **miss 归因/缓存倒计时暂不做**：本地 DeepSeek 缓存在 30–60m 间隔后仍多次命中（如间隔 502s 后 prevCtx 185600 → read 187264），固定 5m 倒计时会误导；前缀指纹需 harness 逐请求哈希与遥测扩展，另立批次。
- **验证**：智序 `pnpm run check:zhixu` 7/7 PASS（34 文件 1435 Vitest）、runtime.json commit `3af706ce`、安装版网关 `gateway.restart-ready` 返回 `installIntegrity: ok`；探针脚本用完即删，不落仓库。

## 混合架构：现有边界与演进方向（2026-12-31 定调，2027-01-01 核验）

> **状态：部分修订**。区分已落地的进程边界、同一进程内的职责划分与未来拆分目标。

- **纠正记录**：`1c8d62d` 只记录了方向，没有拆分网关。该提交的 `src/*.ts` 实为 38 个，旧数字 34 来自 v1.0.0，漏算 `capabilities`、`mcp`、`mcp-probe`、`media-stream`。可用 `git ls-tree --name-only 1c8d62d:src` 复核顶层文件。当前盘点以 MAP §2 为准；文件数不等于独立组件数。
- **取舍**：保留分层单体和少量进程边界。会话、审批和持久化需要一致的生命周期；逐一拆成独立进程会增加 IPC、升级和排错成本。分层表达职责，不代表内核已可独立部署。
- **已实现的四类职责**（按调用方向划分，非四层隔离）：
  1. **网关主流程**：配置与启动、HTTP/WS、会话和审批、转录及恢复、用量与凭据由 Node 网关统一协调。`server.ts` 还负责功能服务初始化和请求分发，不是纯路由层。
  2. **网关内服务**：知识索引和沉淀服务在启动时尝试初始化。关闭向量或自动沉淀不关闭索引。能力目录、文件与媒体、更新检查等直接接入网关；没有统一的可卸载模块接口。D62 识别器按需在进程内加载，D63 朗读由网关直接请求 Edge 服务。
  3. **进程内特性**：`loadFeatures()` 发现并导入各目录入口；功能开关不等于不导入代码。上游观察和审批展示钩子没有审批裁决权；WS 处理器可用 `FeatureSessionControl` 发起操作，例如 `sage.sendToZhixin` 创建会话并提交提示。不是只读沙箱。
  4. **进程外能力**：活跃主会话由独立智序 ACP 子进程执行，空闲可回收。MCP 按配置接入本地子进程或远端服务。智觉是可接入的实例，目录声明、公开快照和在线探测是三种不同证据（MAP §12）。
- **设计目标**：重型或独立演化的能力优先评估进程外方案；和交互紧密的服务可保留在网关。只有实际实现加载开关、生命周期和关闭路径并验证后，才能标为可卸载。
- **前端现状与目标**：主界面使用无构建的 `web/index.html`、共享状态、局部 DOM 更新和增量流式渲染；特性资源单独加载。轻量 MVVM 是约定方向，尚无框架或强制分层。继续区分业务状态、请求状态、过程句柄与临时界面状态。是否拆分按 D38 评估；没有框架对照实验，不能断言引入框架必然退化。
- **验证范围**：源码核对及隔离网关测试只能证明这些调用路径和启动行为；未测量独立拆分后的性能或故障隔离效果。
- **证据**：`src/features.ts`（`LingFeature` 钩子面与目录发现）、`docs/MAP.md` §2（分层架构）/§8（模块索引）/§16（特性扩展）、D1（分层单体）、D13（无框架单文件与 DOM 复用）、D29（智序并入核心）、D37（超长流式原位追加）、D38（无构建单文件前端与拆分触发条件）、D48/D50（MCP 插槽）。

### D62 语音输入 ASR：本地 SenseVoice int8 转写 + 麦克风录制写入草稿（2026-12-31）

> **状态：生效**（实现范围见下文；验证数字仅指该批次。）

- **背景与前置**：全模态路线图 D62。2026-12-31 spike 结论：`sherpa-onnx-node@2.0.4`（Apache-2.0，win-x64 平台包自带 ORT/sherpa DLL）在 Node 24/Windows 可直接加载；`OfflineRecognizer.createAsync` 初始化 1.0–1.2s，37.81s 中文样本解码 1.6–2.1s（RTF 0.04–0.05），RSS 348→510MB。模型选型坑：`sherpa-onnx-sense-voice-...-2025-09-09` 是粤语微调、`sherpa-onnx-paraformer-zh-int8-2025-10-07` 是四川话微调（看 README 来源不只看名字，已删）；标准 **`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17`**（239MB，自带中文标点与 ITN）CER 1.6%（16k wav）/2.3%（webm/opus→wav），优于无标点的标准 Paraformer-zh。用户选定先做 D62 产品化；D1 决策（本地优先、云可选）此前已批。
- **决定**：
  1. **后端服务 `src/speech.ts`**：`SpeechService` 懒加载 `sherpa-onnx-node` 的 `OfflineRecognizer.createAsync` 并进程内单例，`decodeAsync` 串行排队；`speech.status` 纯检查文件与 WS 帧预算不加载原生模块（缺模型返回中文原因与 `speechModelDir` 提示）；`speech.transcribe` 只接受 16kHz 单声道 16-bit PCM WAV base64，校验头/fmt/data 与 0.2s–`maxAudioSeconds`（由 `maxWsPayloadBytes` 推算并封顶 120s）；识别文本 trim 并合并重复末尾标点（SenseVoice 偶发「。。」）；错误码 `speech_model_missing`/`speech_load_failed`/`speech_failed`/`speech_audio_*`。
  2. **传输**：复用已鉴权 WS JSON 单条消息（`audioBase64`），不上 HTTP 上传新端点；`config.example.json` 的 `maxWsPayloadBytes` 模板 1MB→4MB（≈98s 上限），自用 config 16MB（封顶 120s），前端录制上限 60s。音频**仅在内存**解码，不落盘、不写 events/日志/账本——比「临时文件用后即删」更彻底。
  3. **前端采集不做 ffmpeg**：`getUserMedia` + `AudioContext({sampleRate:16000})`（不支持时回退默认采样率，用 `downmixSpeechChunks` 整数倍均值抽取/线性插值降到 16k）+ `ScriptProcessor` 采集 Float32 → `encodeWavBase64` 封装 16k 单声道 16-bit WAV；不用 MediaRecorder webm/opus，免去网关内置 ffmpeg（GPL 打包面）与二次转码损失；停止/失败必释放 MediaStream 轨道与 AudioContext。
  4. **交互**：composer 新增 `#mic-btn`（麦克风/停止方块两态 + `#mic-timer` 计时/「识别中…」）；转写文本**追加进输入框草稿，不自动发送**（遵循「草稿留给用户」）；模型不可用/无权限 toast 原因；录制达到上限自动停止。
  5. **配置与分发**：核心配置键 `speechModelDir`（相对 config 目录解析，默认 `<configDir>/models/asr/<默认模型名>`，模型 239MB 不入仓；自用安装版 config 指向 `T:\models\asr\...`）；`sherpa-onnx-node@^2.0.4` 进 dependencies，`assemble-stage.mjs` 与 `sync-installed.ps1` 镜像 `node_modules/sherpa-onnx-node` 与平台包 `sherpa-onnx-win-x64`。
- **代价与边界**：仅半双工（点按开始/停止，整段录完再识别），不做唤醒词、常驻监听、流式边说边出、云端 ASR provider（云语音留给后续可选 provider）；CPU 2 线程解码、模型首次加载 ~1.2s 计入首个请求；模型权重独立分发（SenseVoice LICENSE 指向 FunASR 许可，模型许可复核留待公开发布策略，不随公开仓分发权重）；`ScriptProcessor` 已标记废弃但 WebView2/Chromium 仍可用，未来可迁 AudioWorklet（需放宽 CSP script 源或用同源模块文件）；受 `maxWsPayloadBytes` 限制，低配模板用户可录时长变短（status 会给出 `maxAudioSeconds`）。
- **验证**：`npm run typecheck` 0；全量 **328/328**（新增 `test/speech.test.ts` 9 例、`web-ui.test.ts` 语音输入 2 例）；真实模型 WS `speech.transcribe` 经 37.81s 中文样本实测返回完整标点文本（CER 1.6%，见 spike 记录）；§8/§4/§9/§11/§14 已同步。

### D63 对话朗读：Edge 神经语音 + 回复朗读按钮 + 自动朗读开关（默认关）（2026-12-31）

> **状态：生效**（实现范围见下文；验证数字仅指该批次。）

- **背景与选型**：全模态路线图 D63（与 D62 合成 v1.2.0 语音闭环）。§5.2 的两条集成路径中选**智灵网关直连合成**而非经智觉 MCP `zhijue_tts`：朗读是前端对某条回复的直接动作，不应依赖 MCP server 在线或走 agent 工具循环；`msedge-tts@2.1.1` 为 MIT 许可可与公开 MIT 仓共存，且与智觉 `tts.mjs` 同源（云健 `zh-CN-YunjianNeural` +0% 为用户 D 版耳朵验收结论），spike 实测内存 `toStream` 首条约 1.3s、25.6KB MP3（帧同步 `0xfff3`）。本地高质感/音色克隆与云端豆包语音按路线图留作后期可选 provider。
- **决定**：
  1. **后端 `src/tts.ts`**：`TtsService.synthesize` 先做 `cleanTextForSpeech`（去代码围栏/链接目标/标记符，压空白），空文本或 >1800 字抛 `bad_request`；音色仅允许白名单 `TTS_VOICES`（云健默认/云希）；内容寻址缓存 `<dataDir>/tts-cache/<sha256前32位>.mp3`（tmp+rename 原子写、损坏/过大缓存自动忽略、可随时删），同 key 并发去重；合成失败/无效音频（MP3 魔数校验）/超时/过大统一 `tts_failed`；音频只在内存与缓存文件，不写事件日志。
  2. **配置与 WS**：核心键 `ttsVoice`（白名单校验，非法加载报错）与 `ttsAutoRead`（默认 false）；WS `speech.synthesize {text,voice?}` → `{audioBase64,mimeType:'audio/mpeg',voice,cached,bytes,elapsedMs}`；`tts.status` → `{autoRead,voice,voices}`；`tts.configure {autoRead?,voice?}` 校验布尔/白名单后 `patchConfigFile` 写回并同步内存 config 与返回值。
  3. **前端**：助手气泡「复制」旁新增 `朗读/停止` 按钮（`.msg-read`，播放中 `.reading` 高亮）；点击清洗并 `splitSpeechChunks` 按句读/逗号分 ≤420 字段逐段合成 → Blob URL → `new Audio()` 串行播放，`ended`/`error`/停止/切段都释放对象 URL；`stopReadAloud()` 递增 token 并先暂停当前音频再取消等待，保证中断立即生效；新消息 `turn_start`、切换会话 `loadSession`、发送 `sendPrompt` 都停止播放；设置弹窗新增「语音朗读」区（音色下拉 + 自动朗读回复，默认关），保存经 `tts.configure` 落盘；开启自动朗读后 `turn_end(end_turn)` 触发 `maybeAutoReadLastReply()` 朗读最后一条助手回复，同一 block 只自动读一次。CSP 不变（`media-src 'self' blob:` 已允许 Blob 音频）。
  4. **打包与依赖闭包**：`msedge-tts` 带来 axios 等约 40 个传递依赖，静态白名单易漏；新增 `scripts/prod-deps.mjs` 从 `package-lock.json` 计算生产依赖（直接+传递，按平台跳过未安装可选包），`assemble-stage.mjs` 与 `sync-installed.ps1` 统一按清单复制/镜像 `node_modules`。
- **代价与边界**：Edge TTS 依赖网络与微软朗读接口（非官方稳定 API，需联网且音色/可用性受微软控制，失败只 toast 不重试队列）；不做语速/音量/音高 UI、逐词高亮、思考过程朗读、本地或云端其他音色；长回复按 420 字串行多段播放，段间有短暂停顿；自动朗读只读最后一条助手回复（含「（代码略）」占位），默认关；缓存目录不设容量上限（每次 ~数十 KB，可手动删）。`sync-installed.ps1` 现在会同步生产依赖 node_modules（仍不碰 runtime/node_modules 与 devDependencies）。
- **验证**：`npm run typecheck` 0；全量 **334/334**（新增 `test/tts.test.ts` 5 例、`web-ui.test.ts` 对话朗读 1 例覆盖朗读/停止/设置落盘/下一轮自动朗读）；真机 Edge 合成 spike 1.3s/25.6KB MP3；安装版网关实测 `speech.synthesize` 云健 1.36s/35.6KB/5.93s MP3、缓存命中 1ms、云希 1.24s/36.0KB/6.0s，`tts.status` 默认 `{autoRead:false,voice:'zh-CN-YunjianNeural'}`；样片 `T:\zhijue-studio\d63-tts\{yunjian,yunxi}.mp3` 留作云健/云希 A/B 听感；构建/同步脚本改动由 `packaging-scripts.test.ts`/`sync-installed.test.ts` 覆盖；§4/§5/§8/§9/§11/§14 已同步。
- **同批修复（D63 同步时真机暴露）**：`gateway.close()` 原先逐个 `ws.close()` 并等待 `wss.close()`/`server.close()` 回调，WebView2 页面 keep-alive HTTP 连接与未完成的 WebSocket 关闭握手会让进程卡在退出码 42 之前，Rust 看护等不到退出码从而重启失败。改为关闭时直接 `ws.terminate()`，并在 `server.close()` 后调用 `server.closeAllConnections?.()`；真机 `sync-installed.ps1 -GatewayOnly -WaitForIdle` 复测网关 pid 25452→24604、桌面壳 pid 38072 不变、页面自动重连。

### 联网抓取继承 Windows 系统代理：上游进程补齐 `http(s)_proxy`（2027-01-01，用户反馈）

> **状态：生效**（2027-01-01）

- **背景与取证**：用户反馈「联网功能好像有问题了」。会话 `491d818c` 的事件显示 `web_fetch https://en.wikipedia.org/wiki/IntelliJ_IDEA` 失败 `UND_ERR_CONNECT_TIMEOUT`（直连 10s 超时）；同机 WinINET `ProxyEnable=1`（浏览器可用），PowerShell 走系统代理 200，用安装版 undici + 代理实测该地址 200（275KB），关闭代理直连 8s 超时。根因：智序上游 `dsh-http-proxy` 只认 `http_proxy/https_proxy/no_proxy/all_proxy` 环境变量，明确不读 Windows 系统代理；`buildUpstreamEnv` 也未注入这些变量，导致 `web_fetch` 与浏览器网络行为不一致。
- **决定**：`src/config.ts` 新增 `parseWindowsSystemProxy()`（解析 `reg query` 输出，支持单地址与 `http=/https=` 分协议，只接受 `http(s)://`，忽略 SOCKS/PAC/非法值，绕过列表丢弃 `<local>` 与 IP 段通配、保留 `*.domain`）与 `readWindowsSystemProxy()`；`buildUpstreamEnv` 在合并 legacy/`process.env`/`credentials.env`/`upstreamEnv` 后仍无显式代理变量时注入系统代理（显式 `no_proxy` 不被覆盖）。显式代理变量优先且不探测系统；`UpstreamEnvOptions.systemProxy` 供测试注入，`null` 关闭。
- **代价与边界**：仅补上游进程（LLM、web_fetch、HTTP MCP 同走进程级 dispatcher，与用户系统代理语义一致）；PAC-only、SOCKS、自定义 CA 仍不支持（上游约束），失败保持原直连行为；不读/不输出代理地址明文明文到日志或文档；不改变网关自身与配置键。
- **验证**：`npm run typecheck` 0；全量 **344/344**（`test/config.test.ts` 新增 3 例）；本机 `readWindowsSystemProxy()` 实测返回 `http_proxy/https_proxy/no_proxy`；真机复测见 CHANGELOG 同条目。

### 资源管理器定位不可见修复：`revealPathInExplorer` 去掉 `windowsHide`（2027-01-01，用户反馈）

> **状态：生效**（2027-01-01）

- **背景与取证**：用户反馈「打不开文件，只是说定位到文件夹，但没有打开文件管理」。复现：当前实现 `spawn('explorer.exe', ['/select,"<path>"'], { detached, windowsHide: true, windowsVerbatimArguments: true })` 生成的 Explorer 窗口经 `IsWindowVisible` 为 `false`，去掉 `windowsHide` 后为 `true`；本机 Shell.Application 里有 54 个不可见的 Explorer 窗口残留（多为 T:/DSs 产物目录），说明每次点击都只建出隐藏窗口。根因是 libuv 的 `windowsHide` 以 `SW_HIDE` 启动 GUI 进程，Explorer 照此隐藏新窗口，而函数在 spawn 后即返回 `true`，前端 toast 误报成功。
- **决定**：`src/external-open.ts` 的 `revealPathInExplorer` 不再传 `windowsHide`，并加可选 `run` 注入参数供测试；新增 `test/external-open.test.ts` 2 例（参数形态 + 不带 `windowsHide`；`ZHIXU_LING_NO_SHELL=1` 抑制不 spawn）。顺手关闭本机残留的不可见 Explorer 窗口。
- **边界**：仍为 fire-and-forget（explorer.exe 成功也常返回非 0），不等待窗口出现；`openExportDir`/`exportSessionToDisk` 原本未传 `windowsHide`，不受影响；非 Windows 与 `ZHIXU_LING_NO_SHELL=1` 行为不变。
- **验证**：`npm run typecheck` 0；全量 **346/346**；安装版同步后真机 WS/点击见 CHANGELOG 同条目。