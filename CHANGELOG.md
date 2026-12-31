# 变更记录

版本号遵循语义化版本（x 主版本.y 大版本.z 小版本）。开发期的 `1.3.0-dev.*` 迭代全部合并为 `1.0.0` 首个公开基线；实现细节以 `docs/MAP.md`（实现地图）与 `docs/DECISIONS.md`（决策台账）为准。

## [Unreleased]

### 2027-01-01 · 文件夹定位改为可见的资源管理器窗口

- **修复**：`revealPathInExplorer`（「在文件夹中显示」/ `workspace.reveal` / `localFile.revealImage|Media` / 笔记打开兜底）拉起 `explorer.exe` 时传了 `windowsHide: true`，libuv 以 `SW_HIDE` 启动，Explorer 只创建不可见窗口，前端却按返回 `revealed: true` 提示「已在资源管理器中定位文件」，表现为「说定位了但文件管理没打开」。改为不传 `windowsHide`，并补 `test/external-open.test.ts` 2 例锁定参数与不隐藏约束；安装版残留的 54 个不可见 Explorer 窗口已清理。`openExportDir` 与 `exportSessionToDisk` 本就未传 `windowsHide`，不受影响。
- **验证**：`npm run typecheck` 0 错、全量 **346/346**（Windows、Node 24.24.0）；真实 spawn 复现对照：带 `windowsHide` 新窗口 `IsWindowVisible=false`，去掉后 `true`。

### 2027-01-01 · 联网抓取继承 Windows 系统代理

- **修复**：联网能力（`web_fetch` 等上游出站请求）在开启 Windows 系统代理的机器上仍直连而超时（真机证据：会话 `491d818c` 抓 Wikipedia 报 `UND_ERR_CONNECT_TIMEOUT`，而系统代理开启、同一地址经代理 200）。根因：智序上游 `dsh-http-proxy` 只读 `http_proxy/https_proxy/no_proxy/all_proxy` 环境变量，不读 WinINET 系统代理。`src/config.ts` 的 `buildUpstreamEnv` 在没有任何显式代理环境变量（legacy `.env`/`process.env`/`credentials.env`/`upstreamEnv`）时读取当前用户 WinINET 设置，转为 `http_proxy/https_proxy/no_proxy` 注入上游进程；`parseWindowsSystemProxy` 支持单地址与 `http=/https=` 分协议写法，忽略 SOCKS/PAC/非法值，绕过列表丢弃 `<local>` 与 IP 段通配（loopback 由上游自动绕过）。显式设置的代理变量始终优先，未改动网关自身与其它配置。
- **验证**：新增 `test/config.test.ts` 3 例（解析启用/分协议/禁用/SOCKS/非法；`buildUpstreamEnv` 注入、显式 `HTTP_PROXY`/`HTTPS_PROXY` 优先且不探测系统、`systemProxy:null` 关闭），`npm run typecheck` 0 错、全量 **344/344**（Windows、Node 24.24.0）。

### 2027-01-01 · 设计记录校准

- 纠正 MAP §2、§6、§12 和 DECISIONS D10、D35、混合架构的实现边界与历史口径。区分启动初始化、可选行为、进程隔离和后续目标，标注短历史错误遗漏及沉淀证据限制。
- README 改引版本来源；修订运行时、补丁、语音外发和签名说明。未改产品行为、默认配置或发行版本。
- 补齐公开仓源码重建补丁：此前遗漏 9 个路径且部分已有文件内容过期。从冻结提交 181d6850 还原后与 df10282d 对照，底座差异为零；不替换已发布资产。
- 文档检查覆盖真实文件和特性计数、知识索引启动、运行时及版本来源，补查三级编号决策的状态行。修复组装测试夹具遗漏 setup 标记，验证制品名或 setup 与包内提交不一致时拒绝组装。
- 复核补正遗漏口径：OPERATIONS §6.1 的「最新 Release」改为 `v1.2.1`；第三方许可汇总去掉「当前完整功能即 v1.0.0 / 基线 271487bb」旧口径并补对 `df10282d` 的核对；MAP §16 标注旧内测树同号 `v1.2.1`；新增文档「最新 Release」与 `updates.json` 一致性检查。
- 验证：Windows、Node 24.24.0，类型检查通过，341/341 测试通过（零跳过）；补丁已在隔离索引实际应用并比对。此前提交记录为 Node 24.22.3 下 340/340。此次未重建或替换发行包。

## v1.2.1（2026-12-31）

> 2026-12-31 补丁版：内置智序运行时更新为 0.1.0 @ `df10282d`（与 `zhixu-harness` 当前 HEAD 一致；补齐 v1.2.0 发布包内 12-26 旧制品缺失的 8 个提交：计费缓存 TTL 分档与 reasoning、Kimi/v4-pro 会话中追加工具、thinking_tokens 映射、RACS 前缀稳定性门禁、kimi-k3.2-flash/MiniMax-M4-Highspeed 模型薄覆盖、10k 提示预算守卫、D50 prompt 登记）。新增 `assemble-stage.mjs` 发布门禁：`zhixu/runtime.json` 的 commit 必须与 `vendor/zhixu-runtime-<commit>.tar.gz` 文件名及 `scripts/setup.mjs` 的 `RUNTIME_COMMIT` 一致。按 2026-12-31 规则，非主版本不再实测，本版只构建与同步。

### 修复
- **zhixu**：同步智序自有层到 df10282d 并更新 vendor 运行时制品（补 12-30/31 计费/成本/RACS 改动）
- **release**：组装门禁校验内置智序 runtime 的 commit 与制品/源码基线一致

### 文档
- **release**：标记 v1.2.0 已发布

### 杂项
- **version**：1.2.1

## [1.2.0] - 2026-12-31

> 2026-12-31 定版。本版是 v1.1.0 后的语音闭环里程碑（D62 本地语音输入 ASR + D63 对话朗读），并汇总计量与缓存诊断增强、网关重启卡死修复与生产依赖打包清单；语音识别模型权重需另行下载，不随包分发。

### 新增

- **D63 对话朗读：助手回复一键朗读 + 自动朗读开关（Edge 神经语音，默认关；MAP 已同步）**：全模态路线图 D63。① 后端新增 `src/tts.ts`：`msedge-tts@^2.1.1`（MIT，与智觉配音同源）动态加载、`toStream` 内存收集 MP3（60s 超时、MP3 魔数校验、≤4MB）；`cleanTextForSpeech()` 把回复 Markdown 清成口语（代码围栏→「（代码略）」、链接保文字、去标记符/标题/列表/引用、压空白）；`TtsService.synthesize()` 内容寻址磁盘缓存 `data/tts-cache/<sha256前32位>.mp3`、同 key 并发去重、文本 1800 字上限、错误码 `bad_request`/`tts_failed`；`TTS_VOICES` 仅云健 `zh-CN-YunjianNeural`（默认，与智觉 D 版一致 +0%）与云希 `zh-CN-YunxiNeural`。② 配置键 `ttsVoice`（白名单校验）与 `ttsAutoRead`（默认 false）；WS `speech.synthesize {text,voice?}`（返回 `{audioBase64,mimeType:'audio/mpeg',voice,cached,bytes,elapsedMs}`）、`tts.status`（`{autoRead,voice,voices}`）、`tts.configure {autoRead?,voice?}`（校验并写回 config.json）。③ 前端：助手回复气泡「复制」旁新增「朗读/停止」按钮，点击清洗并按句读/逗号分 ≤420 字分段，逐段请求合成→Blob URL→`new Audio()` 串行播放，结束/出错/停止释放对象 URL；再次点击、新消息 `turn_start`、切换会话、发送新消息都会中断播放；设置弹窗新增「语音朗读」区（音色下拉 + 自动朗读回复勾选，默认关），保存走 `tts.configure`；开启自动朗读后在 `turn_end(end_turn)` 自动朗读最后一条助手回复（同一条只读一次）。④ 打包：新增 `scripts/prod-deps.mjs` 从 package-lock 计算生产依赖闭包（直接+传递），`assemble-stage.mjs` 与 `sync-installed.ps1` 改为按该清单镜像应用 `node_modules`（覆盖 ws、sherpa-onnx、msedge-tts 及其传递依赖），CI/夹具不受影响。测试：新增 `tts.test.ts` 5 例 + `web-ui.test.ts` 对话朗读 1 例，全量 **328→334/334**、typecheck 0。真机（安装版网关，已 sync 并原地重启）：`tts.status` 返回云健默认/云希可选/自动朗读关；`speech.synthesize` 云健首条 1.36s/35.6KB/24kHz mono 48kbps MP3 5.93s，同文本缓存命中 1ms，云希 1.24s/36.0KB/6.0s（样片留 `T:\zhijue-studio\d63-tts\yunjian.mp3`、`yunxi.mp3` 供 A/B 听感）；页面已含 `tts-voice-select`/`tts-auto-read`/`msg-read`/`speech.synthesize`。**边界**：仅本机朗读（Edge 在线接口，需联网；不做本地/其他云端音色与语速音量 UI、不做逐词高亮）；音频只在内存与 `data/tts-cache` 缓存，不进事件日志；自动朗读默认关且只在正常 `end_turn` 触发。

- **D62 语音输入 ASR：本地 SenseVoice int8 转写 + 麦克风录制写入草稿（MAP 已同步）**：全模态路线图 D62。① 后端新增 `src/speech.ts`：模型目录解析（`speechModelDir` 相对 config 目录，默认 `<configDir>/models/asr/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17`，需 `model.int8.onnx`+`tokens.txt`，缺失返回中文原因）、`maxSpeechSecondsForPayload()` 由 `maxWsPayloadBytes` 推算可传音频（1MB≈24s、16MB→120s 上限）、`parseWavBase64()` 严格校验 16kHz 单声道 16-bit PCM WAV（0.2s–上限，`speech_audio_invalid`/`speech_audio_too_short`/`speech_audio_too_long`）、`normalizeSpeechText()` 清首尾空白并合并重复末尾标点；`SpeechService` 懒加载 `sherpa-onnx-node@^2.0.4` 的 `OfflineRecognizer.createAsync`（进程内单例、并发串行 decode、音频只在内存不落盘，错误码 `speech_model_missing`/`speech_load_failed`/`speech_failed`）。② 新 WS `speech.status`（可用性/模型目录/原因/`maxAudioSeconds`，不加载原生模块）与 `speech.transcribe {audioBase64}` → `{text,durationSec,elapsedMs,lang}`；配置键 `speechModelDir` 与 `config.example.json` 模板补键，`maxWsPayloadBytes` 模板 1MB→4MB。③ 前端 composer 新增 `#mic-btn`（麦克风/停止两态、录制红底脉冲与计时、识别中状态）：`getUserMedia` + `AudioContext({sampleRate:16000})`（不支持则默认采样率）+ `ScriptProcessor` 采集，停止时降采到 16k、封装 16k 单声道 16-bit WAV base64 发 WS，转写文本追加进输入框草稿**不自动发送**；最长录制 `min(60, status.maxAudioSeconds)` 自动停；停止/失败释放麦克风轨道；模型缺失/无权限给 toast 原因。④ 打包/同步：`sherpa-onnx-node` 与平台包 `sherpa-onnx-win-x64` 纳入 `assemble-stage.mjs` 与 `sync-installed.ps1` 镜像（Windows x64，模型仍需另放 T 盘不入仓）。测试：新增 `speech.test.ts` 9 例 + `web-ui.test.ts` 语音输入 2 例（假 AudioContext/MediaStream 录制→16k WAV→转写进草稿且不自动发送、模型缺失提示），全量 **317→328/328**、typecheck 0。**边界**：只做半双工按键式本地转写（不做唤醒词/常驻监听/流式边说边出/云端 ASR provider/自动朗读——朗读属 D63）；模型权重不随仓/安装包分发；真实麦克风采集需在装好的桌面壳里授权后人工验收。

- **DeepSeek 推理 token 入账 + 缓存未命中尖峰诊断 + 推理强度切换保护（MAP 已同步）**：① 智序上游补丁（本地提交）`llm-deepseek/src/translate.ts` 的 `updateUsage` 新增映射 `usage.output_tokens_details.thinking_tokens → TokenUsage.reasoningTokens`（非法值同策略 MALFORMED_RESPONSE），补齐 DeepSeek Messages 路径推理 token 缺失——此前智灵账本 DeepSeek「含推理」恒为 0，而输出成本占账单约 40%；`upstream-patches.json` 登记 B 类补丁与 `stream.spec.ts` 两条用例，`pnpm run check:zhixu` 7/7 PASS。② 智灵 `src/usage.ts` 新增 `inputMissCostOf()` 把未命中 token 按当前峰谷价折成钱；`usage-ledger.ts` 新增 `cacheDiagnostics(days)`——以本范围未命中 token 中位数 ×3 且 ≥8000 为阈值筛出偏高未命中调用，返回估算费用与粗略归因（cacheRead=0 → 整段未命中；否则 → 前缀漂移/缓存过期/上下文改写），按费用降序取前 5；新 WS `usage.cacheDiagnostics`（protocol/server 同步登记），结果并入右侧「各模型 Token」面板的缓存 tooltip 追加行（无尖峰时不占位、无新增常驻文案）。③ 前端 `setConfig('reasoning_effort')` 在有历史 `telemetry` 调用记录且切换档位时弹确认（实测中途改 effort 会整段击穿前缀缓存），reasoning 下拉 title 常驻说明该副作用；首次设置与切回原值不拦。④ Trae 定时任务「DeepSeek 每日情报监控」从 09:00（高峰起点）挪到 08:50 空闲段。测试：`model-usage.test.ts` +2（尖峰筛选/归因/去重/空目录）、`web-ui.test.ts` reasoning-select 断言维持；`npm run typecheck` 0、全量 **315→317/317**。**边界**：前缀指纹级归因（模型切换/压缩/能力加载精确定位）与 RACS 规范化门禁、服务端搜索分流留待下批（P1-5/6/7）；本轮诊断为只读账本推算，不改遥测协议。

- **缓存健康度与成本拆分 + 工具输出封顶（MAP 已同步）**：① 智灵 `src/usage.ts` 新增 `costBreakdownOf()`（未命中/缓存读/缓存写/输出四类估算费用）与 `cacheSavingsOf()`（把全部输入按未命中价为基线的预估节省），`usage-ledger.ts` 的 `usage.models` 行/总计与 `usage.today`/`usage.session` 汇总新增 `hitRate`、`estimatedSavings`、`costSplit`；右侧栏「各模型 Token」新增紧凑摘要行 `#model-usage-cache` 显示「缓存命中 X% · 净省 ¥Y」，悬停 title 展开读写比、写入摊销（每写入 1 token 换回多少次缓存读）、5m/1h TTL 分布、四类成本拆分与节省口径；今日/本次对话费用 tooltip 补缓存命中与节省行，无新增常驻解释文案。② 智序同批 `394f7954`（本地提交）：`kimi-k3.2-flash` 开启 `supportsMidConvoSystemMessages`/`supportsMidConvoToolAdditions`（raw API 探针实测两模型接受会话中 `{role:'system',tools:[...]}` 并返回 tool_calls；`llm-pi-ai` catalog/config 两处 B 类补丁登记），能力包加载改为尾部追加工具、不再改写请求开头工具表；`spill-policy maxInlineTokens` 12500→6000，工具输出入库前稳定封顶并落盘可回读（只影响新工具结果、不改写历史前缀）。测试：`usage.test.ts` +1（共 +4）、`web-ui.test.ts` 模型面板用例增摘要行/TTL 分布断言，全量 **314→315/315**；`npm run typecheck` 0；智序 `pnpm run check:zhixu` 7/7 PASS（1318 Vitest）。

### 修复

- **网关优雅重启卡死（D63 同步时真机暴露）**：`server.close()` / `wss.close()` 等待 WebView2/浏览器 keep-alive 连接与 WebSocket 关闭握手，导致 `gateway.restart` 以 42 退出前卡在 close 里，Rust 看护等不到退出码、页面停在 403/拒绝连接。修复：关闭时 `client.ws.terminate()` 主动断链，并 `server.close()` 后调用 `server.closeAllConnections?.()` 销毁 keep-alive/空闲连接；真机 `sync-installed.ps1 -GatewayOnly -WaitForIdle` 复测通过（网关 pid 25452→24604、桌面壳 pid 38072 不变、页面自动重连）。

- **计费正确性：缓存写入 TTL 分档 + reasoning 透传 + 旁路云调用入账（MAP 已同步）**：原实现把全部 `cacheWriteTokens` 按未命中输入价计，遇到 Kimi K3 系列 1h 写入（官方 2×未命中价）与 MiniMax-M2.7 系列 Anthropic 主动缓存写入（1.25×）会少算；对话沉淀与知识库问答的云调用也完全绕开账本。改动：① 智序上游补丁 `TokenUsage` 增可选 `cacheWrite5mTokens`/`cacheWrite1hTokens`、pi-ai `mapUsage` 读取 `cacheWrite1h`/`reasoning` 并从 Kimi 响应头 `Msh-Usage-Cache-Write-Tokens-5m/1h` 拆分写入、ACP `_zhixu/session_event` 转发非零新字段（智序仓同批提交，见其 `DECISIONS` 第 8 节第 13 条与 `ZHIXU.md §19`）；② 智灵 `src/usage.ts` 价格带支持可选 `cacheWrite5m`/`cacheWrite1h`/`cacheStorage`，`costOf` 按 TTL 分档计价（1h 缺价目返回 null 不猜价；`cacheStorageTokens` 仅预留不计价），新增 `usageFromOpenAiResponse()` 把 DeepSeek/OpenAI 兼容响应 usage 归一为互斥口径；③ `pricing.json` 补 Kimi K3 四模型 `cacheWrite5m`/`cacheWrite1h`（k3.2-flash 2/4、k3.1-pro 13/26、k3.1-pro-highspeed 26/52、k3 20/40）与 MiniMax-M2.7/M2.7-highspeed `cacheWrite5m: 2.625`；④ `usage-ledger.ts` 账本条目保留新字段与 `source`（`session`/`distill`/`ask`），`today()`/`session()`/`modelTokenUsage()` 汇总 TTL 拆分、reasoning 与 `bySource`；⑤ `src/distill.ts` 与 `src/knowledge.ts` 解析云响应 `usage`，`server.ts` 以 `distill:<uuid>`/`ask:<uuid>` 记入同一账本（本机 Ollama 不入账），`usage.today` 等返回 `bySource`；⑥ `web/index.html` 的耗费 badge tooltip 展示 5m/1h 缓存写、推理 token 与来源行，各模型卡 tooltip 展示 TTL 拆分/推理明细（无新增常驻文案）。测试：`usage.test.ts` +3（TTL 价格与缺价目不计价、OpenAI usage 归一、账本 TTL/推理/来源汇总）、`zhixu-ext.test.ts` 增新字段转发断言、`distill.test.ts`/`knowledge.test.ts` 假云带 usage 并断言 `bySource` 入账；`npm run typecheck` 0、全量 **314/314**。**边界**：`cacheStorage` 暂不计价（GLM 缓存存储限时免费且接口不逐请求返回）；未拆分厂商的旧记录按 5m/未命中价兼容；本轮不含 TTL 自适应下发、工具输出压缩与缓存看板新面板（后续批次）。

## [1.1.0] - 2026-12-30

> 2026-12-30 定版（对应 main 提交 `095c637`，CI run 52654653074 通过）。本版汇总 v1.0.0 后的模型目录精简、知识库增量刷新与体检、前端性能/交互打磨、热更新与网关看护、通用 MCP 插槽、能力中心与工具契约浏览器、智觉图片/音乐工具链，以及图片/音频/视频预览能力。

### 新增

- **通用 MCP Server 配置插槽（D48，MAP 已同步）**：新增 `src/mcp.ts` 与核心配置键 `mcpServers`（默认 `[]`，写入 `config.example.json`）。配置中的标准 ACP MCP 声明经 `normalizeMcpServers()` 严格校验/归一化（stdio 的 `command` 相对路径相对 config.json 目录解析为绝对路径，`env`/`headers` 支持对象或 `{name,value}` 数组，HTTP 仅允许 http/https，重名/坏配置加载即报错），由 `AcpProcess.newSession/resumeSession` 透传到 ACP `session/new`/`session/resume`，底座 `mountAcpMcpServers` 负责真正挂载。**本次不内置任何 MCP server、不含智觉专用代码**，空配置与旧版行为完全一致；未来智觉（zhixu-vision）等外部能力包提供 MCP Server 后，只需在用户 `config.json` 增加一条声明即可接通。新增 `test/mcp-servers.test.ts` 10 例（归一化校验 + 请求透传），全量 289→299。非空 server 的端到端真机链路留待首个真实 server 接入时验证（详见 MAP §12）。
- **智觉（zhixu-vision）作为仓内独立能力子树随仓开源（D49，MAP 已同步）**：新增 `capabilities/zhijue/`——智觉 **v0.3.3（alpha，2026-12-30）** 的**脱敏发布快照**（49 个文件，MIT，根 LICENSE 覆盖并在子目录附副本）：含 `src/`（`zhijue.project/v1` 契约校验、标定时长模型、Edge 配音、发音词典、逐字字幕、HTML 模板、渲染/QC、作业状态机、stdio MCP Server 五工具）、`bin/zhijue.mjs`、`skills/zhijue-director/` 导演契约、`examples/`、62 个 `node:test` 测试、`docs/VISION.md`（L0–L5 能力分层）、`eval/`（盲评协议、scorecard 聚合/语速标定脚本、5 道虚构/通用考题 h1–h3+a1–a2 与独立评审 JSON）及公开 README（快速开始/MCP 接入/第三方许可与 Edge TTS 非官方免责）。**不含**：作者真实项目考题 r1–r5 与对应盲评（内部备份文件名/完整 SHA256/端口/代号）、含私有引用的完整 CHANGELOG 与 scorecard、`.git/node_modules/out`、73MB 评审帧与音视频产物；快照由智觉私有主树新增的 `scripts/sync-opensource-snapshot.mjs` 以 `git ls-files` 白名单一键生成，Markdown 内作者本机路径已占位化。该子树是**独立 ESM/Node 体系：不被智灵 `tsconfig.json` 与 `scripts/run-tests.mjs` 扫描、不进网关运行时与 NSIS 安装包、不触发 sync-installed/真机 WS**；加入后 `npm run typecheck` 0 错、`npm test` **299/299**（与 D48 基线一致）。智觉开发主树、完整 git 史与内部 eval 继续保留在私有本地仓 `T:\mostidea\zhixu-vision`（自动本地提交授权不变），后续里程碑重跑同步脚本刷新快照；未来 M4 接通智灵时，`mcpServers` 声明的 command 可指向该子树（先在目录内 `npm i`）或开发主树。
- **左侧新增「能力」标签（D51，MAP 已同步）**：解决「用户不知道智灵有哪些增量能力」的可发现性问题。左栏在「会话/知识库/文件」后增加第 4 个核心标签「能力」，分两组卡片：① **内置能力**——智序 7 个按需能力包（联网查阅、技能库、浏览器操作、子代理、仓库概览、全盘找文件、本机小模型），每张卡含质感渐变字标、一句话说明、风险/工具数、可点击示例提示词（点击只填入输入框不自动发送）与展开后的真实工具名；② **插件 · MCP**——列出 `config.json` 已声明的 MCP server（本机当前为智觉），进入标签自动通过新 WS `capabilities.probe` 做最小 MCP 握手探测，状态灯展示「检测中 / 连接正常·N 工具 / 连接失败+原因」，可手动重探，展开显示工具 chips。后端新增 `src/capabilities.ts`（产品目录 + 脱敏视图模型，id/顺序与智序 `zhixu/capabilities` 注册表测试对齐）与 `src/mcp-probe.ts`（零依赖 JSON-RPC over stdio：initialize→initialized→tools/list，8s 超时、inflight 去重、失败归一不抛），WS 新增 `capabilities.status`（纯读）/`capabilities.probe`；**env/headers 的值任何情况下不下发前端**。UI 为成品级：骨架 shimmer、卡片 stagger 入场、hover 抬升、状态灯脉冲、空态虚线卡、`prefers-reduced-motion` 降级、全程 DOM API/textContent。新增 `test/capabilities.test.ts` 4 例（目录漂移守卫/脱敏/探测/WS 全链路）与 `web-ui.test.ts` 能力中心用例 1 例，全量 **299→304/304**、`npm run typecheck` 0 错。本期**不做**界面增删 MCP server 与能力开关（写配置、会话重启与审批安全边界另立 D52 候选）；MCP 探测只证明握手与工具可枚举，不代表工具业务调用成功。
- **能力中心 × 智者双向联动（D52，MAP 已同步）**：打通「发现能力 → 智者澄清 → 成稿 → 发智灵执行」闭环。① **能力→智者**：能力标签每张卡（7 内置 + MCP）新增「✦ 找智者打磨」按钮，`buildCapSeed()` 组装「能力名 + 能力边界 + 首个示例 + 请求澄清」上下文，经 `window.ZhixuLingUI` 新增的 `registerSageHandoff/handoffToSage` 松耦合桥交给 `web/features/sage.js`：自动切到智者标签、刷新本机模型状态，可用时开一条干净的澄清会话并把 seed 作为第一条用户消息自动发出（复用既有 `sage.start`/`sage.send`，不改 WS 协议）；Ollama 未就绪时 seed 暂存为 `pendingSeed` 并提示，用户启动模型打开开关后在 `startChat` 成功分支自动补发；智者特性未加载/桥缺失时核心侧降级为把 seed 填入主输入框，不丢需求。② **智者→能力感知**：`src/capabilities.ts` 新增 `buildCapabilityBrief(names)`——7 个内置能力一句话边界 + 已配置 MCP 插件的真实工具名（智觉 5 工具补登到 `MCP_SERVER_CATALOG.tools`）；`sage.send` 聊天与多轮 `sage.compile` 整理的 Ollama 请求在静态 system 契约段之后追加**第二条 system 动态能力清单**（保持 `SAGE_SYSTEM_PROMPT`/`SAGE_COMPILE_SYSTEM_PROMPT` 常量与 `messages[0]` 精确契约不变），让智者追问关键参数、整理出的最终提示词能点名建议使用的能力/工具且不编造清单外工具；单轮 compile 仍按既有规则原话直通、不调模型。测试：`capabilities.test.ts` +1（brief 内容与 MCP 名过滤，共 5 例）、`web-ui-sage.test.ts` +1 真实 jsdom 联动 E2E（点智觉卡按钮→自动切智者→seed 渲染→假 Ollama 回复→断言 chat 请求第二条 system 含 `zhijue_validate`、末条为 seed）、`sage.test.ts` 两处既有多轮/聊天用例补注入断言、`web-ui.test.ts` 能力用例补 8 个 handoff 按钮与无桥降级；`npm run typecheck` 0 错，全量 **304→306/306**。完整 MCP 可视化增删/停用管理顺延 D54。
- **能力中心去引导化、收敛为「元层注册表」（D53，用户产品判断驱动）**：用户指出能力卡的场景示例与「找智者打磨」自动剧本「更像是引导，剥夺了用户的自主探索权」，明确「删大部分引导，必要的元层面引导还是需要」。据此：① 删除 7 内置能力与 MCP 卡片的全部预设示例提示词（`examples` 数据字段、`.cap-example*` 渲染与 CSS、点击填 prompt 交互）；② 智觉 tagline 由内部工序枚举改为**本体定义**——「视听内容生产层（L0–L5）：中立工程契约描述脚本/旁白/画面/字幕，经确定性时间轴、配音字幕与质量门生产讲解视频及信息视觉，通过 MCP 暴露 guide/validate/preview/render/job 原语」，澄清智觉成品是视听内容、文本只是原料/工序/附属产物；③ 面板顶部提示改为元层心智说明「智能体可调用的能力原语 · 展开查看工具与契约」；④ 智者联动**去剧本化**：`buildCapSeed()`（含首个示例+导演指令+自动发送）改为 `buildCapContextDraft()`，只生成 `【能力上下文】标题(id/mcp:name)`+本体定义+`可用工具：…`+空的「我的目标：」槽；智者侧 handoff 改为切 tab、必要时本地建档后把草稿填入输入框并聚焦，**不自动发送**（已有会话追加保留输入、模型未就绪暂存 `pendingDraft`），按钮更名「✦ 在智者中讨论」；⑤ 保留并强化元信息：工具契约名（MCP 视图新增 `tools` 字段，不依赖探测）、来源/风险/状态灯/传输目标、展开工具 chips、`buildCapabilityBrief` 与 Markdown 渲染。测试改写既有 3 处断言（用例总数不变）：断言无 `.cap-example`、降级草稿正则、智者 E2E 改为「草稿不自动发送（`chatBodies===0`）→ 用户补目标手动发送后链路打通」；typecheck 0、全量 **307/307**。沉淀产品原则：后续界面元信息/契约优先，预设场景与自动引导一律按需化、不自动注入或发送。
- **能力计数口径澄清：分组双单位徽标 + 技能手册真实扫描（D53 补充，307→308）**：用户问「你之前说有十几个，现在好像只有七个」。核对权威注册表后确认是三个计数单位混用：**7 个能力包**（左侧卡片，`CAPABILITY_PACKS`）、**19 个包内工具原语**（`provides` 之和：web1/skills1/browser12/subagents1/repo-survey1/everything1/local-model2）、以及由「技能库」包按需读取的**磁盘 SKILL.md 手册**（第三类）。修复「分组标题只有一个 7 容易被读成只有 7 个能力」的呈现缺口：① `CapabilitiesStatus` 新增 `builtinToolCount`（19）与 `mcpToolCount`（探测成功用真实 `tools/list` 数，否则回退契约目录工具数），前端分组徽标改为「**7 包 · 19 工具**」「**N 个 · M 工具**」；② 新增 `scanSkillCatalog({workspace,dshHome,…})`，按 `@deepseek-ai/dsh-skill-filesystem` 同口径扫描 `<projectRoot>/.dsh/skills`、`<projectRoot>/.agents/skills`（项目根取向上最近 `.git` 祖先）、`$DSH_HOME/skills`（跳过 `.system`）、`~/.agents/skills`，识别 `<name>/SKILL.md` 目录束与平铺 `<name>.md`，校验 frontmatter `name`+`description`、排除 `disable-model-invocation`，跨根同名去重，随 `capabilities.status/probe` 的可选 `workspace` 入参返回 `skills:{total,roots[]}`；③ 技能库卡片新增中性脚注「技能手册 N 份（用户根 u · 当前项目根 p，跨根同名去重）」，hover title 列各根路径与计数（前端只做项目/用户分类，不暴露内部提供方标识，过 frontend-hygiene 的 DSH 字面量门禁）；④ 每次进入能力 tab 静默重取 status 以刷新随工作区变化的技能计数，首次自动探测仍只跑一次。测试新增 `scanSkillCatalog` 单测 1 例（临时目录覆盖目录束/平铺/缺 frontmatter/禁用/`.system` 跳过/跨根去重/空根），增强 WS 与 jsdom 断言（双计数、workspace 技能、徽标文案、脚注）；typecheck 0、全量 **308/308**。
- **工具契约浏览器（D55，元层探索强化，308→309）**：落实「点工具名看参数和说明书」。① MCP 探测 `tools/list` 现在保留每个工具的 `inputSchema`（≤12k 字符，不可序列化/超大省略），`McpProbeTool` 增 `inputSchema`；② 新增两个只读 WS：`capabilities.toolContract {server?,tool}`——带 server 从探测缓存（未就绪现探测并缓存）取 MCP 工具的描述+JSON Schema，不带 server 在内置 7 包 `provides` 中返回静态归属（packId/packName/risk/本体说明，`inputSchema:null`，内置实时 schema 由智序运行时在会话中持有）；`capabilities.toolGuide {server}`——**仅**允许调用 `MCP_SERVER_CATALOG[server].guideTool` 白名单只读工具（当前只登记智觉 `zhijue_guide`），新增 `callMcpReadOnlyTool()` 最小 JSON-RPC 客户端（initialize→initialized→`tools/call`，提取 text content ≤30k，8s 超时，isError/reject 归一），明确**不是通用 MCP 工具执行代理**（任意 tools/call 与审批留 D54）；③ 前端能力卡展开后的工具名由静态 `<span>` 改为可点 `.cap-tool-btn`，弹出成品级 `#cap-contract-overlay` 契约弹窗（来源徽标、描述、`<pre class="cap-schema">` 美化 JSON、内置工具的 schema 边界说明；Esc/遮罩/× 关闭、焦点落到关闭键、reduced-motion 降级，JSON 全程 textContent 无 innerHTML）；MCP 卡新增虚线 `.cap-guide-btn`「阅读说明书 · zhijue_guide」，弹窗内复用安全 `markdownToFragment` 渲染实时 guide；未探测/失败时 MCP 工具 chip 回退显示契约目录 `tools` 名，点击经 WS 现取。真机截图复核后补两处显示层收口：guide 文本经 `toProductGuideText()` 在 WS 出口把创作侧宿主自述转为智灵产品文案（保留技术命令/路径与契约正文，只中性化宿主名）；Markdown 渲染器把不可导航的相对代码链接（如 `` [`docs/VISION.md`](../../docs/VISION.md) ``）渲染为 `<code>` 文本，不再裸露整段 Markdown 语法。测试：假 MCP 夹具补 `inputSchema` 与 `tools/call`（返回含宿主自述的 `FAKE_GUIDE_CONTENT`），`capabilities.test.ts` 新增 contract/guide WS 用例 1 例（内置静态契约、MCP schema、未知工具/缺参 `bad_request`、白名单 guide 文本与出口文案中性化、未配置 server 拒绝），既有探测用例补 schema 断言，`web-ui.test.ts` 能力用例补「chip→schema 弹窗→关闭→相对代码链接渲染→guide 按钮→Markdown 弹窗→关闭」链路；typecheck 0、全量 **309/309**、文档/卫生门禁全过。
- **图片可见性与产物定位（D56，真机用户反馈「智灵不能直接查看图，也没有在文件管理器中打开，体验极差」，309→310）**：会话证据（`2ecbb1ea`）显示 agent 已用脚本生成真实 PNG（`T:\DSs\output\starry-sky.png`，1920×1080）并经 `read_image` 回读自检，事件 `tool_call_update.content` 内带 base64 图片 block，但智灵工具卡只渲染文本、文件树点击 PNG 仅提示「二进制不支持预览」、回复里的产物路径是纯文本。修复三段断链：① 工具结果图片——前端新增 `extractToolImages()` 兼容 ACP 嵌套（`{type:'content',content:{type:'image'}}`）与扁平 MCP（`{type:'image'}`）两种形态，仅收 png/jpeg/gif/webp 并按 base64 魔数嗅探兜底（**拒绝 SVG/未知载荷进 `<img>`**），`buildBlocks` 合并去重为 `block.images`，工具卡内嵌缩略图（≤6 张、lazy、最高 300px）、含图卡默认展开，点击进 `#image-lightbox` 灯箱（Esc/遮罩/关闭、焦点与 reduced-motion 适配）；同时修正 `extractToolText()` 不再把 image content 的巨型 base64 序列化进文本输出。② 工作区图片预览——`readWorkspaceFile()` 对 ≤10MB 且扩展名属于栅格图片的文件读全量并校验魔数，通过后返回 `image:{mediaType,dataBase64}`，预览弹窗渲染 `img.preview-image`（棋盘格衬底、最高 70vh、可点灯箱），超大/不支持的二进制给中性提示并引导「在文件夹中显示」。③ 产物定位——新增 WS `workspace.reveal {sessionId,path}`（protocol 同步），`resolveWorkspaceFile()` 复用工作区边界/符号链接校验且要求文件存在，`revealPathInExplorer()` 以 `explorer.exe /select,"<abs>"`（verbatim 参数、detached、`ZHIXU_LING_NO_SHELL=1`/非 Windows 抑制）定位；文件树每个文件行新增文件夹 SVG 图标按钮（无 innerHTML），预览弹窗头部新增「在文件夹中显示」，均有 toast 反馈。测试：`workspace-files.test.ts` +1 例（真实 1×1 PNG 内联往返 + 伪装后缀拒绝），`gateway.test.ts` workspace 用例补图片 read/reveal/越界断言，`web-ui.test.ts` 文件树用例补行内 reveal、图片预览、弹窗 reveal、`extractToolImages` 形态与 SVG 拒绝断言；typecheck 0、全量 **310/310**、文档/卫生门禁全过。**边界**：本轮不做助手回复内裸路径自动 linkify（工具卡图片 + 文件树 + reveal 已闭环），不做 AI 文生图 provider（智觉 L2 配图/L3 生成影像仍按 VISION.md 属未建适配器，需另立项目与凭据/计费设计）。
- **豆包 AI 生图正式入链 + 回复内图片路径芯片（D57+D58，用户批准「顺手做掉补丁，以后自动做」，用例数仍 310）**：① **D57 跨仓**：智觉仓新增 `src/providers/doubao-cli.mjs`——用当前 Node 直跑本机 `@bytedance/doubao-cli/scripts/run.cjs`（默认 `T:\tools\npm-global\...`，`DOUBAO_CLI_JS` 可覆盖），封装 `doubao -p <确定性生图任务> -C <dir> --output-format json --permission-mode always_allow`；导出纯函数 `buildImagePrompt/parseDoubaoResult/extractResultText/parseImageCliArgs/sniffImageMime` 与可注入 `runner` 的 `generateImage()`（超时 200s、混杂 `[cli-chat]` 日志按行提取唯一 `{"type":"result"`、is_error/缺产物/过小/坏扩展名归一为中文错误、落盘后魔数嗅探返回 base64+mime）。新增 `zhijue image "<描述>" --out <jpg|png> [--timeout]` CLI；MCP server 工具 **5→6**：`zhijue_image {prompt,outputPath,timeoutMs}` 返回文本元数据 + `{type:'image',data,mimeType}` block（直接被 D56 的 `extractToolImages` 渲染）。智觉仓新增 `test/doubao-provider.test.mjs` 8 例（假 runner 离线）并扩展 `mcp-server.test.mjs`（六工具排序契约 + 缺参 isError 不触网），全量 **71/71**；智灵侧仅同步 `MCP_SERVER_CATALOG.zhijue.tools` 为 6 项（加 `zhijue_image`）与 capabilities 三处断言，typecheck 0、全量 **310/310**。定位决策（用户纠偏「有了豆包智觉定义就比较全能」）已重写智觉 `docs/VISION.md` §1 能力总纲/§3 表/新增 §3.2/§6 路线（智觉仓 commit `121cbc0`）：智觉=契约导演QC层+自研 L1+豆包全模态云端层，L0–L5 是可替换架构位而非残缺清单。② **D58 路径芯片补丁**：助手 Markdown 行内代码若整体是本地栅格图片路径（Windows 绝对/相对/裸文件名，png/jpg/jpeg/gif/webp，排除 URL），由 `parseLocalImageCode()` 识别并渲染为 `button.md-img-path`（「图」徽标 + 文件名，`data-image-path` 保留原文）；document 委托 `openImagePathChip()`：路径在当前会话 `currentWorkspace()` 内（绝对路径按根大小写不敏感相对化）→ 复用 D56 `openPreview` 应用内看图；区外路径走新增 WS `localFile.revealImage {path}`——严格绝对路径 + 图片扩展白名单（`extname` 拒双扩展）+ `statSync` 存在/文件/≤10MB，仅调 `revealPathInExplorer` 资源管理器定位，**不读内容、不执行系统关联**。web-ui 文件树用例补芯片渲染→点击出 `img.preview-image`→关闭→非图片 code 不芯片化；gateway workspace 用例补 revealImage 成功/相对路径/非图片/不存在四类断言；前端卫生门禁 10/10。
- **智觉展示名去窄化（D59，用户「已经全能了，视频生产就多余写出来了」，用例数仍 310）**：豆包技能矩阵接入后智觉已是覆盖 AI 生图/生成式视频/音乐/后期与确定性讲解片的全能视听层，再挂「· 视频生产」后缀既多余又把能力说窄。`MCP_SERVER_CATALOG.zhijue.displayName` 由 `智觉 · 视频生产` 改为 **`智觉`**——能力中心卡片标题、D55 说明书弹窗标题（`${displayName} · 说明书` → 「智觉 · 说明书」）、D52 智者 handoff 草稿首行（`【能力上下文】智觉（mcp:zhijue）`）、`buildCapabilityBrief` 插件行全部由同一数据源驱动，web 层零硬编码改动；产品定位继续由 tagline「视听内容生产层（L0–L5）…」与智觉 `docs/VISION.md` §1 能力总纲/§3.2 承担。门面文案：智灵公开快照 [capabilities/zhijue/README.md](capabilities/zhijue/README.md) 与智觉仓模板 `scripts/opensource-readme.md` 的首句「AI 视频生产层」同步改为「**AI 视听内容生产层**」，并补一句云端 AI 生图/生成式视频/音乐/后期经豆包 CLI 技能矩阵接入（开发主树演进；快照仍对应 v0.3.3 确定性流水线）。测试同步 4 处字符串断言（`capabilities.test.ts` 展示名/brief 包含与过滤、`web-ui-sage.test.ts` handoff 正则），typecheck 0、全量 **310/310**、门禁 10/10。**刻意不改**：eval 基线夹具 `eval/cases/a1-unsourced-claims.json` 中的旧措辞（历史评测输入，改动会污染基线）、CHANGELOG/Obsidian 历史记录（保留认知演变）、tagline 中「生产讲解视频」等事实性能力描述（去掉的是窄标签，不是删除视频能力）。
- **统一媒体层 D60（全模态路线图首个里程碑，用例数仍 310）**：让智灵能在对话/文件树/工具结果里直接播放音频与视频，为 D61 `zhijue_music`、D62/D63 语音回路铺传输与展示层。① 后端新增 `src/media-stream.ts`：`MediaTokenVault`（WS 鉴权后签发 24 字节随机令牌、绑定单绝对路径、TTL 2h、过期清除）、`serveLocalMedia()` 处理 `GET /local-media?mtoken=`——令牌 403、扩展名 MIME 白名单（mp3/wav/ogg/opus/m4a/aac/flac/mp4/m4v/webm/mov/mkv）、文件丢失 404、`parseByteRange()` 支持 `bytes=start-end` 与 `bytes=-suffix`，206+`Content-Range`/`Accept-Ranges:bytes` + `createReadStream({start,end})` 边下边播/拖拽，无 Range 走 200 全量，统一 `nosniff/no-store`；② 协议新增 WS `media.sign {sessionId,path}`（经 `resolveWorkspaceFile` 边界+存在校验与 `mediaPreviewKind` 白名单后签发，返回 `{url,kind,path}`）与 `localFile.revealMedia {path}`（工作区外音视频/图片芯片兜底，严格绝对路径+扩展名+存在，仅 `explorer /select`）；`workspace.read` 对音视频扩展名**优先**返回 `media:{kind}`（不依赖字节 NUL 密度，也不内联大 base64、不可当文本编辑），`WorkspaceFilePreview` 增 `media?` 字段；CSP 增 `media-src 'self' blob:`；③ 前端：Markdown 行内代码音视频路径（`parseLocalMediaCode`，复用抽出的 `localPathShape` 校验）渲染 `button.md-media-path[data-kind]` 芯片（「音」绿/「视」紫徽标），点击 `openMediaPathChip()` 工作区内走 `openMediaPreview/mountSignedMedia` 调 `media.sign` 挂载 `<audio class=preview-media-audio controls autoplay>`/`<video class=preview-media-video controls autoplay>`，区外走 `localFile.revealMedia`；文件树点击音视频经 `data.media` 分支复用同一播放器；D56 工具图片体系扩展 `extractToolAudios/extractToolVideos`（兼容 MCP 扁平 `{type:'audio'|'video'}` 与 ACP 嵌套 content block、mime 前缀校验、按 src 去重），tool block 增 `audios/videos` 与 `.tool-audios/.tool-videos` 播放器，含媒体的工具卡默认展开；两个提取器挂 `window.ZhixuLingUI` 供 jsdom；④ 测试：gateway workspace 用例补 `media.sign` 成功（token 正则）、`/local-media` 200 全量字节一致+`Content-Type/Accept-Ranges/Content-Length`、`Range: bytes=0-3` 与 suffix 206 内容正确、坏令牌 403、非媒体 `bad_request`、越界 `path_outside_workspace`、`localFile.revealMedia` 成功/坏扩展；web-ui 文件树用例补 audio/video 提取器（含错误 mime 拒绝）、音频/视频芯片→签名播放器（断言 `src` 为 `http://127.0.0.1:<port>/local-media?mtoken=`）、文件树 tone.mp3 点击走 media 提示分支出播放器；typecheck 0、全量 **310/310**、map/decisions/frontend-hygiene 10/10；CHANGELOG/DECISIONS/MAP 同步。**安全边界**：媒体令牌短期+路径绑定+loopback Host 白名单（既有 `requestAllowed` 防 DNS rebinding）+工作区边界，不引入任意文件读取；音视频不进 WS 长消息/事件日志/git。真机 mp3/mp4 播放验收后补一处预览头部文案修正：音视频预览不再显示文本编辑器的「仅预览前 256KB」限制，改为「在线播放（支持进度拖动）」，避免误导。
- **智觉第 7 工具 `zhijue_music` 入目录（D61，用例数仍 310）**：智觉仓新增 SeedMusic `text_to_music` 适配器、`zhijue music` CLI 与 MCP `zhijue_music`（文本 + audio block，支持 duration/lyrics/instrumental；真机 spike 验证 18s M4A/AAC，并处理豆包保留真实 `.m4a` 容器而不伪装 `.mp3` 的行为）。智灵侧仅同步 `MCP_SERVER_CATALOG.zhijue.tools` 为 7 项（加 `zhijue_music`）、tagline 补「音乐」，并更新 capabilities 三处断言（deepEqual、未探测 `mcpToolCount=7`、brief 工具循环）；播放/工具 audio block 渲染已在 D60 落地，本轮不新增 WS/UI。`zhijue_music` 同 `zhijue_image` 属有订阅账号额度消耗的生成工具，不进 `toolGuide` 只读白名单；通用审批/参数表单/额度确认仍归 D54。

### 修复

- **首个真实 MCP server（智觉）接通：补齐 ACP SDK 必填数组与 prompt-contract 段登记（D50）**：D48 插槽接入智觉 stdio server 后，真机会话先后暴露两个 fail-closed 断链。① 安装版 `@agentclientprotocol/sdk@1.4.0` 的 `zMcpServerStdio`/HTTP schema 把 `args`、`env`、`headers` 列为必填数组，而 `normalizeMcpServers()` 在缺省时省略字段，导致整条 server 声明在入站 zod 解析时被**静默丢弃**（插桩实证：旧载荷 `newSession mcp=0`，补 `env:[]` 后 `mcp=1 → mount CALLED → plugin OK zhijue`）；现 stdio 恒输出 `{name,command,args:[],env:[]}`、HTTP 恒输出 `{...,headers:[]}`，仍保持 stdio 不带 `type` 的底座线缆约束。② MCP 挂载后 `@deepseek-ai/dsh-mcp-resources` 注入 `mcp-resource-servers` 固定前缀段，智序 prompt-contract 白名单未登记该段而拒绝装配；已在底座与智灵仓内运行时副本同步登记 `runtime.mcp-resource-servers`（priority 47、256 token 预算）并补红→绿测试。真机 WS（`T:\zhijue-studio` 工作区、真实 DeepSeek 会话）请求工具表含 5 个 `mcp__zhijue__*`，模型真实调用 `mcp__zhijue__zhijue_validate` 校验智觉示例工程，返回 `ok:true / scenes=4` 并回复 `M4_TOOL_OK`；首轮请求总输入 5190 tokens（含用户提示、动态上下文与 20 个工具 schema），未触 10k 固定提示红线。验证：智灵 `npm run typecheck` 0 错、`npm test` **299/299**；智序 `pnpm run check:zhixu` **7/7 PASS**、`pnpm run test:zhixu` **125/125**、assembly token 守卫 **4/4**。注意：本次只验收 MCP 工具链路与 `zhijue_validate`，对话内 `preview/render` 完整出片（M4.2）尚未验收；`sync-installed -GatewayOnly` 不镜像 `zhixu/` runtime，安装版 prompt-contract 为外科热修，下次 runtime 制品重建自然携带。
- **修复智者回答的 Markdown 裸露渲染（2026-12-30 用户真机反馈）**：智者（本机 qwen）回复普遍含 `**加粗**`、`` `行内代码` ``、有序/无序列表等 Markdown，而 `web/features/sage.js` 的 `renderMessages` 此前一律 `textContent` 纯文本渲染，导致星号/反引号原样裸露、列表不成形（CSS 虽有 `pre-wrap` 保换行但不解析标记）。现把核心安全渲染器 `markdownToFragment`（纯 DOM 构建、代码块 `textContent`、链接仅 http(s)，无 `innerHTML`）经 `window.ZhixuLingUI` 暴露给特性脚本，智者**助手气泡**（聊天视图与历史详情共用同一渲染函数）改为 Markdown 富文本，配套 `web/features/sage.css` 新增 `.sg-msg-body.sg-md .md-p/.md-list/.md-h/code/.md-pre` 窄气泡紧凑排版（暖色调主题 code 底色适配）；用户消息、「思考中…」pending 气泡、最终提示词编辑框与历史 prompt 保持纯文本。新增 `web-ui-sage.test.ts` 用例：含加粗/行内代码/两种列表的回复渲染出 `strong/code/ol>li×2/ul>li×2` 且 textContent 不含 `**` 与反引号；全量 **306→307/307**、typecheck 0。

### 交互优化

- **智觉说明书与能力中心文案收敛（用户反馈「有些文案不适合直接放出来，有点多余，尽量不要过度声明」，310→311）**：智觉说明书不再把面向 agent 的 5.6k 字符导演契约（内部路径/命令、L0–L5 分层、工艺红线、开发历史、MCP SDK 坑）原样渲染到产品弹窗。`MCP_SERVER_CATALOG.zhijue` 新增 `guideText` 产品侧短说明，`capabilities.toolGuide` 对该已知产品直接返回静态文案（不再为打开说明书 spawn 一次 MCP `tools/call`）；未配置静态文案的第三方插件仍走 `zhijue_guide` 只读调用与 `toProductGuideText()` 最小中性化。能力卡 tagline 从长定位段压缩为「讲解视频、配音字幕、信息图、AI 图片与音乐。」；删除能力工具栏口号「智能体可调用的能力原语 · 展开查看工具与契约」及无用 CSS；说明书按钮由「阅读说明书 · zhijue_guide」改为「说明书」，弹窗去掉 `zhijue_guide · 只读` 徽标和「由 … 实时返回的插件契约（只读，不触发渲染/计费）」元说明；工具 Schema 弹窗与音视频预览头部同步去掉解释性长句（媒体头部不再显示「在线播放（支持进度拖动）」，播放器控件本身已表达）。测试新增 `toProductGuideText` 1 例并改写 capabilities/web-ui 断言，typecheck 0、全量 **311/311**、门禁 10/10。
- 右侧状态栏「各模型 Token」面板改为**固定 4 张模型卡视窗、超出在列表内部滚动**（用户反馈：模型一多整条右栏跟着滚）。列表外包 `#model-usage-wrap`（`.mu-list-wrap`），`#model-usage-list` 限高为恰好 4 卡：CSS 以 `--mu-row-h:42px` + `--mu-gap:5px` 兜底算出 `max-height:183px`，真实浏览器渲染后 `fitModelUsageList()` 按首行 `offsetHeight` 与 computed `row-gap` 写内联精确值（真机 45px 行→195px；jsdom 等零布局环境自动跳过），窗口缩放经 rAF 重校准；滚动条收为 6px 细条，`scroll-snap-type:y proximity` 让卡片对齐，`overscroll-behavior:contain` 阻断滚动链（滚到边界不带动右栏）；`updateModelUsageEdges()` 按滚动位置切换 wrap 的 `.can-up/.can-down`，用 mask 在仍有内容的边缘做 16px 渐隐提示。同时移除旧的 `rows.slice(0,8)` 截断与「另有 N 个模型未展开」脚注——网关 `usage.models` 本就返回全量聚合行，现在全部渲染、列表内滚动。扩展 `web-ui.test.ts` 既有用例播种 10 个模型（越过旧 8 条上限），断言全量 10 行渲染、无「未展开」脚注、wrap 包裹与 `overflow-y:auto`/`max-height:183px` 兜底样式（MAP 已同步）。
- 同面板第二轮精简（用户：「外部滑动好像有点多余，然后减少那个明显的解释性文字」）：① 删除列表下方常驻脚注「本机网关累计 · 缓存读计入输入侧 · 金额为估算」（`.mu-foot` 节点与 CSS 一并移除），完整口径原样迁入 `.mu-title` 的 `title` 悬停提示，信息不丢、界面不铺解释文字；② 消除右栏外层滚动：新增 `.status-group-cost` 类并打通 `#status-rail`→`.rail-status`（`min-height:0`）→费用组（`flex:1 1 auto;min-height:0`）→`#model-usage`（`min-height:0`）→`.mu-list-wrap`（flex 列+`min-height:0`）→`#model-usage-list`（`flex:0 1 auto;min-height:60px`）的收缩链，矮窗口下列表从 4 卡视窗自动收缩到 60px 保底并始终内部滚动；CDP 多视口实测 1707×1027（用户主屏 2560×1600@150% 的最大化客户区）、1366×768、1280×720 下右栏 `scrollHeight===clientHeight` 无外部滚动条，仅 <640px 极矮窗口保留 `overflow-y:auto` 兜底；③ 滚动条只保留 `::-webkit-scrollbar*` 定制（6px、透明轨道、圆角滑块、button 隐藏）——排障确认不能同时设标准 `scrollbar-width:thin`：Chromium 会因此切到标准滚动条渲染路径，把 webkit 定制整体旁路并在本机画出经典箭头（CDP 2x 局部截图 + computed `scrollbar-width` 定位，删除该标准属性后恢复预期细条）。真机 CUA 滚轮验证内部滚动/吸附与外层固定；`web-ui.test.ts` 补脚注移除、title 迁移、费用组收缩类、`min-height:60px` 与 `scrollbar-width:auto` 防回潮断言（MAP 已同步）。

### 2026-12-29 候选批次明细

> 以下为 2026-12-29 候选批次明细：当时已完成本地全量测试、真实上游冒烟、NSIS 安装包隔离安装/桌面冒烟/卸载验收与本机安装版同步。最终 v1.1.0 于 2026-12-30 继续纳入 D48–D61、媒体层与文案收敛后定版。

#### 模型目录

- 模型下拉从五家 18 个精简为 **11 个**当代代表模型（D45 初版 10 个 → D46 接入两个新型号到 12 → D47 移除将下架的 K2 系列后 11）：DeepSeek `deepseek-flash`/`deepseek-v4-pro`；MiniMax `MiniMax-M3.1-Flash`/`MiniMax-M4`/`MiniMax-M4-Highspeed`；GLM `glm-5.3-flash`/`glm-5.4`；Kimi `kimi-k3.1-pro`/`kimi-k3.2-flash`（默认）；腾讯 `hy4-flash`/`hy4`。新增 `VISIBLE_PROVIDER_MODELS` 白名单与 `filterVisibleModels()`，并入 `filterConfigOptionsByProviders` 唯一过滤入口（先按 Key 隐藏整组、再裁代表模型）；未知 provider 原样保留，已登记厂商白名单零命中时 fail-open 保留整组；过滤只裁选项不改写 `currentValue`，失效当前值的同厂商迁移与上游切换由 `SessionManager.resolveModelConfig` + `replacementModelValue` 负责（见 D47）。MiniMax 默认模型由 `MiniMax-M3` 调整为 `MiniMax-M3.1-Flash`，Kimi 默认由将下架的 `kimi-k2.7-code` 调整为 `kimi-k3.2-flash`；`pricing.json` 保留全部旧模型价格供历史账单计价，`data/model-catalog.json` 缓存无需清理（展示层读取时过滤；决策 D45/D47，测试 284→289）。
- 同日完成两个线上新型号的底座接入闭环（用户「做」批准）：智序仓 `944ab198` 在 `zhixu/harness-acp/cordis.patch.yml` 给 `minimax-cn`/`moonshotai-cn` 写显式 `models` 列表（旧 id 稀疏继承 pi-ai 1.9.0 目录，新增 `MiniMax-M4-Highspeed`、`kimi-k3.2-flash` 完整声明），`check:zhixu` 7/7 PASS；安装版 runtime 外科式同步该 patch（原文件备份）。智灵白名单一度扩到 12 项，`pricing.json` 按官方价补 `MiniMax-M4-Highspeed` 10/40/0.6、`kimi-k3.2-flash` 2/8/0.04（元/百万 tokens，2026-12-29 核验）。真机经生产 WS 切两模型各跑一轮均回复 `pong`、遥测模型名一致（Kimi 首跑被压缩守卫拦下：显式 `maxTokens` 不能与 1M 上下文等宽，按官方默认输出预留改 131072 后通过，详见智序 DECISIONS 第 8 节第 11 条与智灵 D46）。Kimi K2 系列官方计划 2026 年 12 月底下线（新注册用户 10-31 起不可用），当日老 Key 实测 `kimi-k2.7-code` 仍在线；当日下午按用户「快下架的直接不收」决定提前移出精选并迁默认，见下条 D47。
- 按用户「快下架的直接不收」移除计划 12 月底下架的 Kimi K2 系列（`kimi-k2.6`/`kimi-k2.7-code`/`kimi-k2.7-code-highspeed`），精选列表 12→**11**：Kimi 组只留 `kimi-k3.1-pro`（旗舰）与 `kimi-k3.2-flash`（新默认，低价 Flash 档），`DEFAULT_PROVIDER_MODELS.kimi` 由 `kimi-k2.7-code` 改为 `kimi-k3.2-flash`；`pricing.json` 保留 K2 旧价供历史账单，智序底座 patch 的全量目录不动（probe 漂移监控与上游 CLI 仍用）。修复迁移跳厂商缺陷：新增 `replacementModelValue()`，旧会话/记忆值命中已下架模型时**优先迁到同厂商当代默认**（此前五家 Key 全配时 `chooseModelValue` 会跳到 DeepSeek），`SessionManager.resolveModelConfig` 两个回退分支接入；新增纯函数用例与网关级旧会话迁移用例（287→**289**），真机播种钉在 `kimi-k2.7-code` 的旧会话经 WS `session.load` 验证就地迁为 `kimi-k3.2-flash` 且落盘。

#### 热更新

- 落地前端热更新第一阶段：新增认证 WS `ui.reload`，网关仅在没有运行轮次时向所有已认证窗口广播刷新；`scripts/reload-ui.mjs` 从用户根 `config.json` 与 `dataDir/token` 解析端口/令牌并发送该方法。`sync-installed.ps1` 新增 `-WebOnly [-NoReload] [-UserRoot <dir>]`，只镜像 `web/`、重建 `install-manifest.json` 并触发热刷新，不停止网关或替换 `src/`/Rust/runtime。前端收到事件后暂存未发送草稿到 `sessionStorage`，再延迟重载并在初始化时恢复；活动轮次期间拒绝广播，避免打断任务（新增 `ui-reload.test.ts` 2 例、扩展 `web-ui.test.ts` 与 `sync-installed.test.ts`，测试 271→275；决策 D41）。
- 明确热更新签名边界：当前本机同步与前端热刷新不要求 Windows Authenticode，SignPath/商业证书暂缓；未来应用自行下载并替换网关、壳或 runtime 前，必须补自管更新清单签名、逐文件 SHA-256、防回滚、原子替换、健康检查与回滚（决策 D42）。
- 新增安全重启预检：认证 WS `update.preflight` 只读返回 `busy/runningCount/runningSessions/safeToRestart` 等状态；`scripts/update-preflight.mjs` 支持单次预检与 `--wait` 轮询（忙时退出码 3）。`sync-installed.ps1` 完整同步 `-Restart` 新增 `-WaitForIdle [-IdleTimeoutSec <秒>] [-IdlePollIntervalMs <毫秒>]`，关闭进程前等待活动轮次结束，等待超时则停止且不强杀；`-WaitForIdle` 不适用 `-WebOnly`（新增 `update-preflight.test.ts` 2 例、扩展 `sync-installed.test.ts` 1 例，测试 275→278）。
- 网关原地重启（热更新第三阶段）：新增认证 WS `gateway.restart`，空闲时先广播 `ui.reload` 让窗口在旧进程退出前加载新前端，再以约定退出码 42 优雅关闭；`/health` 增 `pid`，`scripts/restart-gateway.mjs --wait` 可按 PID 确认新网关。Rust 壳新增 `supervise_gateway` 看护线程，仅对退出码 42 且非应用退出流程中的网关用同一配置重新拉起，桌面窗口不关闭；其他异常退出不自动循环重启。`sync-installed.ps1` 新增 `-GatewayOnly [-WaitForIdle]`，同步 `src/web/docs/scripts` 与根运行文件后只重启网关，不重启桌面壳；Rust 策略补 1 个单测，TS 新增 `gateway-restart.test.ts` 3 例、扩展 `sync-installed.test.ts` 1 例，测试 278→282（决策 D43）。

#### 交互与恢复

- 新增中断后的「继续上次任务」入口：当最后一轮以 `cancelled`/`canceled`/`error`/`interrupted` 收尾时，composer 显示 `#continue-btn`；点击发送固定的可见续跑提示，要求模型基于已有上下文、工具结果和未完成步骤从断点继续，仍复用既有 `session.prompt`、ACP `session/resume` 与冷启动摘要链路，不新增协议方法。正常完成的新一轮、运行中或已关闭会话不显示该按钮；`support/fake-acp.mjs` 新增 `CANCELLED_REPLY` 夹具，`web-ui.test.ts` 补端到端回归。

#### 知识库治理

- 知识体检新增只读「证据契约」报告：识别 `ttlDays` 过期、缺 `verified` 的 TTL 卡、空 `evidence` 字段，以及“覆盖率/逐行读完/全部实测”等强断言缺少 frontmatter `evidence` 的卡片；`zhixu-kind/card-kind/type: audit-snapshot|snapshot|audit-report` 归类为日期快照，只走快照标注而不交给本机模型改写。新增跨卡片重复长主张检测，输出重复位置以推动单一事实卡/链接化；这些结果进入 `knowledge.health` JSON 报告的 `evidence` 与 `crossFile` 字段，并在知识页体检面板直接展示证据候选、重复路径与原文摘要；不自动改写用户知识卡（新增 1 个后端测试并扩展既有前端体检用例，测试 270→271）。
- 修复知识库索引不自动追新（v1.1.0 狗食 P2）：此前 `knowledge.status` 只读统计、`KnowledgeIndex.ensureIndexed()` 在首次建库后成为 no-op，网关长期运行期间新增的会话/笔记（真机即 12 月 28 日批量整理的 6 张卡片与 5 个新会话）必须手动「重建索引」才可检索。新增服务端 `refreshKnowledgeIndex()`：网关启动后 `setImmediate` 先做一次增量扫描，`knowledge.status`/`knowledge.search`/`knowledge.ask` 处理前按 mtime+size 增量 `reindexAll()` 并异步补齐向量；扫描整体失败时记录错误并退回当前 `stats()`，不阻断检索。前端每次进入知识库 tab 都刷新状态（不再仅首次加载），手动 force 重建按钮保留。新增运行中新增会话/笔记经 status 与 search 自动发现的回归 1 例，并把旧 vault WS 用例的首次 status 契约从 `documents=0` 更新为 `1`，测试 283→284；真机安装库已增量追平 42 会话 / 45 笔记 / 3034 chunks，向量 3034/3034、semantic `ready`。

#### 可维护性

- 修复自我审计发现的已核实漂移：移除无静态元素对应的 `$('credential-status')` 死分支；设置按钮 tooltip 从「配置 DeepSeek API Key」改为覆盖五家厂商与应用选项；`frontend-hygiene.test.ts` 新增静态 `$('id')` 引用门禁与旧文案/继续入口断言。同步修正 MAP 的 `maxWsPayloadBytes` 代码兜底与示例模板口径、`session.load.beforeSeq/limit` 分页、`note.kind` 清单、OPERATIONS 图片粘贴说明和易过期硬编码测试数；DECISIONS D5 标记为被 D23 部分修订（测试 268→270）。
- 新增 `test/frontend-hygiene.test.ts` 防回潮门禁：锁定模型别名/provider 路由由后端 `hello.modelAliases` 单源下发，前端不再复制 `MODEL_ID_ALIASES`；`req.risk` 死代码、`innerHTML`、非兼容用途的 DSH 文案不得回潮；前端展示版本必须来自网关数据；`set-version.mjs --check` 与 `resolveAppVersion()` 守住版本号单源。审计确认旧评审中的别名复制、`req.risk`、3 处 DSH 产品文案在当前 v1 主干已清理，唯一 DSH 字面量是旧 `dsh-shell.*` 本地存储键迁移；当前保留无构建单文件前端，拆分触发条件与权衡登记 D38（新增 3 个卫生门禁用例，测试 265→268）。

#### 渲染与性能

- 超长流式回复二次优化：活动助手块在流式期间保持同一个 `.msg.assistant` 节点；短回复继续按 64ms 合并节奏实时 Markdown 渲染，超过 6000 字的长回复改为 `Text.appendData()` 原位追加纯文本尾部，并至少间隔 500ms 低频重排 Markdown，`turn_end`/错误/状态收尾时在原节点内完成最终 Markdown 定稿；切会话、重载会话或清空转录时重置流式视图状态。`support/fake-acp.mjs` 新增 `STREAM:<n>:<delayMs>` 慢节拍与 `STREAM_MD:<delayMs>` 跨片段 Markdown 夹具，`web-ui.test.ts` 新增节点原位复用和跨片段代码块/表格最终解析用例（263→265）。
- 流式渲染优化：`onSessionEvent` 对 `text`/`thought` 增量改为 rAF + 最小间隔 64ms 合并渲染（`scheduleTranscriptRender`/`flushTranscriptRender`），期间不再逐个增量重建侧栏、头部徽标与审批弹窗；`turn_end`/`status`/`config`/工具调用/审批/错误等结构事件仍同步 flush；`loadSession()` 取消待执行的流式渲染；`renderTurnDots()` 仅在轮次签名变化时重算高亮点。实测 REV-A 基线 1000 增量突发：UI 墙钟 11.98s → 约 0.21s，主线程 Task 11.9s → 0.09s，Layout 10.3s → 0.04s，帧 p95 115ms → 12ms（详见 `E:\ai产物\规则与基线\智灵性能基线-流式渲染优化-REV-B`）；`web-ui.test.ts` 新增流式合并回归用例（262→263）。

#### 性能基线

- 新增 `scripts/perf-baseline.mjs`：在隔离用户根与合成夹具上用真实安装版 WebView2 CDP 采集启动、长会话加载（1000 事件可见窗口）、500 项文件树、设置弹窗、流式渲染、WS/knowledge 延迟与进程内存基线；`support/fake-acp.mjs` 增 `STREAM:<n>` 关键字（一次 prompt 向同一条消息突发 n 个文本增量）供流式压测（MAP 已同步）。

#### 测试与门禁

- `test/map-consistency.test.ts` 升级为按章节校验：配置键必须在 §4 表格行、`ClientMessage`/特性 `wsHandlers`/HTTP 路由必须在 §11、模块与桌面文件在 §8、脚本在 §5、特性前端在 §9、测试与 npm scripts 在 §14/§3/§5 登记（MAP 已同步）。
- 新增 `test/packaging-scripts.test.ts`：夹具仓库冒烟覆盖 `set-version.mjs`（五文件同步、`--check` 漂移、非法参数）、`release.mjs`（`--dry-run` 不落盘、拒绝 `--publish --dry-run`、脏树/版本不符/标签已存在拒绝、正式提交 + 附注标签）、`assemble-stage.mjs`（夹具组装、SHA-256 匹配与不匹配、非空目标 `--force`、禁入文件拦截、清单生成）；测试 257→262。

#### 发布工程化

- v1.1.0 候选真机验收：真实智序 `smoke-real-paths.mjs` 9 个场景全部通过；NSIS fast 安装包完成隔离目录静默安装、覆盖安装、独立端口桌面冒烟与默认卸载保留用户数据验证。修复干净 NSIS 安装后 stage 清单未包含安装器注入的根 `install.ps1`/`uninstall.ps1`/安装与卸载 cmd，导致 `install-manifest check` 立即报 `extra` 的问题：`post-install.ps1` 收尾改用安装目录内 Node 重建 manifest，并新增 `installer-scripts.test.ts` 防回潮断言（测试 282→283）。
- `scripts/set-version.mjs`：一条命令同步 6 个文件 7 处版本号（`--check` 只校验）。
- `scripts/assemble-stage.mjs`：一条命令组装发布 stage 目录；NOTICE 等声明文件随 stage 与安装目录同步；目录包入口脚本收进仓库，stage 不再手工补文件。
- `scripts/release.mjs`：版本一致性校验、从上一个 tag 生成 CHANGELOG 段落、更新 `updates.json`、提交并打 annotated tag；仅 `--publish` 才 push main/tag、创建 GitHub Release 并上传资产。Node 发行包改为自动发现。

#### 智序运行时

- 物化上游补丁 `zhixu/upstream-baseline.patch`，runtime 重建不再依赖智序整树归档。

#### 文档

- MAP §13 注明界面显示名 `DeepSeek-V4.1-Flash` 对应配置/API id `deepseek-flash`（2026-12-26 核验 DeepSeek `/models`，非独立计费模型）。
- 新增 `NOTICE.md` 归属与声明；README 补充与 DSH 的关系和商标边界。
- README 新增「界面速览」（走查 GIF、冷暖主题、审批弹窗、状态轨），下载链接改为 `releases/latest`。
- 完成 MAP↔代码全量快审并修正 5 处 stale；对齐 v1.0.0 唯一基线口径。

## [1.0.0] - 2026-12-26

首个公开基线版本。

### 架构

- Tauri 桌面壳 + Node 网关 + 单文件前端，每会话一个智序（zhixu）子进程，走 ACP（JSON-RPC over stdio）。
- 运行时依赖只有 `ws`；知识库用 Node 内置 `node:sqlite` 与 FTS5，不引第三方存储或向量库。
- 可选特性按 `src/features/<id>/index.ts` 目录自动发现，核心不硬编码特性接线。

### 会话

- 会话创建、空闲回收、resume 失败冷启动、崩溃恢复。
- 冷启动摘要双区化。
- 会话智能标题与重命名、会话全文搜索。
- Markdown 导出（网关直写导出目录并定位文件），导出目录可配置。
- 消息点轨道。

### 权限与审批

- 三档权限：read-only / workspace-write / danger-full-access。
- 审批 fail-closed：超时、断连、孤儿审批一律不自动放行。
- 权限与护栏事件审计日志（`<dataDir>/audit/permissions.jsonl`）。
- 工作区文件树从只读预览扩为受控写入（新建、重命名、删除、文本编辑）。

### 提示词治理

- 宿主槽位合同 + 上游白名单硬约束，未登记的槽键会让上游启动失败。
- 上下文块按稳定与易变分层，以复用模型前缀缓存。
- `host.context.knowledge` 槽：专属知识库路径与读写说明。

### 知识库

- 本地会话知识库与只读笔记 vault 双源。
- FTS5 trigram 关键词路 + 本机 Ollama 向量路两路召回，RRF 融合带查询自适应权重；Ollama 不可用时自动降级为纯关键词。
- 接地闸门与语义挽救通道，答案带 `[n]` 出处。
- 对话沉淀：会话提炼为结构化笔记，双哈希实现幂等与「用户改过不覆盖」。
- 知识库本机生成（可选，默认关闭）。
- vault 笔记 Obsidian 深链打开。

### 成本与用量

- 用量账本（幂等写入）、价格表（`pricing.json`，含生效日期与峰谷）。
- 多厂商路由，含腾讯 TokenHub。

### 运维与分发

- 用户数据备份脚本与每周计划任务，zip + SHA-256 sidecar + 轮转。
- NSIS per-user 安装包，内置 Node 与智序 runtime；覆盖升级前备份本地改动，默认卸载保留用户数据。
- 安装完整性校验（`install-manifest.json`）与本地改动检测。
- 仓库内 `vendor/` 提供预构建 runtime，`npm run setup` 一条命令完成解压、链接重建与配置生成。

### 此前开发期能力（本版一并公开，均为实验特性）

- **位置与地图**（`location` / `locationContext`）：默认关闭，需要自备地图服务 Key。
- **自判开关**（`selfJudge`）：默认关闭，未做 A/B 验证。
- **影子策略**（`policy-shadow`）：只读观察层，只在数据目录写统计文件，不参与任何审批裁决；当前无配置开关，会随特性自动加载。
- **智者**（`sage`）：前端开关，用本机小模型把模糊想法聊清楚后再交给主会话；需要本机 Ollama 已拉取模型。`sageModel` 可选，不填则沿用 `knowledgeLocalModel`。
