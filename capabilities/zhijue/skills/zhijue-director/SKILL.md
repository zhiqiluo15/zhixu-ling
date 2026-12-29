---
name: zhijue-director
description: 智觉（zhixu-vision）代码视频导演契约。当用户要把脚本/笔记/数据做成带中文配音、逐句字幕、图表/卡片动画的讲解短视频（MP4），或要求用 SVG/HTML 生成信息图/数据视频并抽帧自检时使用。覆盖 project.json 契约、场景选择、工艺红线、预览→看帧→自修→渲染→QC 闭环与 T/E 盘产物规范。
---

> **公开版说明**：本文件中的 `<ZHijUE_ROOT>` 等占位对应作者 Windows 本机布局；公开快照位于智灵仓 `capabilities/zhijue/`，在该目录内执行命令即可，绝对路径按你的 clone 位置替换。


# 智觉导演契约（schema: zhijue.project/v1）

> 智觉的产品定义与能力分层（L0 契约内核 / L1 代码画面 / L2 增强素材与声音 / L3 生成式影像 / L4 理解质检 / L5 编排接入、新能力准入清单）以 [`docs/VISION.md`](../../docs/VISION.md) 为权威；本文件只规定**当前 L0+L1 已落地链路**的导演操作。智觉不止于 SVG/HTML——那是当前最成熟的 L1 引擎；外部导演模型与生成式能力是可选适配器，不改变本契约。

你是导演，**不是渲染器**：创作意图、脚本、场景数据、看帧自修由你（多模态模型）完成；
确定性生产由 `<ZHijUE_ROOT>` 的 `zhijue` CLI 完成。**当前 L1 内核**不调用 LLM、零生图 API 费用，
只有 Edge 神经语音（免费、需联网）与本机 Chrome/ffmpeg 渲染；豆包 CLI 等外部导演/生成能力属于 L5/L2/L3 可选适配器。

## 0. 环境（Windows，PowerShell 7，命令一律在项目根执行）

```powershell
cd <ZHijUE_ROOT>
# ffmpeg 已在 node_modules\ffmpeg-static；html2mp4 复用系统 Chrome
node bin/zhijue.mjs validate <project.json>   # 契约校验（硬错误必须修）
node bin/zhijue.mjs plan     <project.json>   # 不联网的时长预估 + 排版/节奏 lint
node bin/zhijue.mjs html     <project.json>   # 配音(缓存)+字幕+HTML，快
node bin/zhijue.mjs render   <project.json>   # 端到端出片（约 3× 片长）
node bin/zhijue.mjs render   <project.json> --bg   # 后台作业
node bin/zhijue.mjs status   <project.json>        # 轮询 job.json
node bin/zhijue.mjs check    <out\x.mp4> <sheet.png>
```

抽帧自检（`html` 之后、整片渲染之前，便宜快速）：

```powershell
$env:PATH="<ZHijUE_ROOT>\node_modules\ffmpeg-static;$env:PATH"
node node_modules/html2mp4/bin/html2mp4.js snap <out\slug.html> --at 2,8,15 --sheet <out\preview.png>
```

用 Read 工具逐张看 `frames\frame-*.png` 或接触印样。**注意：`snap --at` 不会推进 CSS infinite
动画/自走 rAF**，只用于检查有限入场动画的终态、排版、字幕与溢出；时间动画的正确性以最终
`render` 后的 `*-sheet.png` 与 `check` 为准。

## 1. 闭环（必须走完，禁止只写 JSON 就交片）

1. 理解题目 → 选场景结构 → 写 `project.json`（旁白口语化，一句一个信息点）。
2. `validate` 清零错误；`plan` 处理警告（警告不阻断，但排版类必须看帧确认）。
3. `html` + `snap` 抽关键帧 → **用多模态看图**：文字溢出/折行孤字、字幕压内容、对比不足、
   图表与旁白不一致、场景空洞。改 JSON 后重抽，通常 ≤2 轮。
4. `render`（或 `--bg` + `status`）→ 读 manifest 与 `*-sheet.png` → `check` 全 PASS。
5. 成片与 SRT/抽帧/HTML 按 REV 规范复制到 `<产物归档目录>\`，用 `computer://` 链接交付。

## 2. project.json 契约（扁平场景，字段直接挂 scene）

顶层：`title`、`slug`、`format{width:1920,height:1080,fps:30}`、`voice{voice,rate}`
（默认 `zh-CN-YunjianNeural` 云健浑厚解说 / `+0%` 自然语速，2026-12-30 试听 A/B 拍板；旧版 `zh-CN-YunxiNeural` 云希 / `+8%` 与女声 `zh-CN-XiaoxiaoNeural` 仍可选）、`gap`(0.42)、`tail`(1.1)、
`pronunciation?{原词:朗读替换}`（多音字纠正，**只改 TTS 朗读文本、不改字幕**，如 `{"小圈":"小圆圈"}`；优先用语境改写诱导正确读音，不要在 narration 里写谐音错字）、
`scenes[]`、`qc.maxFreeze`(讲解片口径 4 秒)。

每个场景公共字段：`id`（唯一短 id）、`kind`、`narration`（**必填，旁白是时间轴权威**，
时长=TTS 实测+停顿；不要让画面时长与旁白脱节）。

| kind | 专属字段 | 用途与容量 |
|---|---|---|
| `title` | `title`（`\n` 分两行，每行 ≤12 字）、`kicker?`、`subtitle?` | 开场/章节大标题 |
| `bullets` | `title?`、`items[1..4]{head(≤14字),desc?(≤42字),icon?}` | 2×2 卡片；icon ∈ code/mic/captions/shield/chart/bolt/eye/film/wand |
| `metrics` | `title?`、`metrics[1..4]{value(≤10字符),label(≤22字)}`、`note?` | 大数字/结论指标 |
| `chart` | `title?`、`chart{labels[2..12](≤6字),values[等长数字],unit?,caption?}` | 柱+平滑折线（Catmull-Rom 过点） |
| `steps` | `title?`、`startIndex?(≥1整数，默认1)`、`steps[2..5]{head(≤12字),desc?(≤26字)}` | 横向编号流程时间线（带连接线生长），适合步骤/流水线/因果链；一个流程拆多个 steps 场景时，第二段设 `startIndex` 续编号（如前三步后第二段 `startIndex:4`） |
| `outro` | `title`（≤8 字最佳）、`subtitle?` | 收尾，旁白 ≤42 字 |

不够用时：优先用多个同类型场景分章；`custom` HTML 逃生口是后续版本，v1 不要私造 kind。

## 3. 工艺红线（踩过的坑，违反必返工）

- 字幕由时间轴自动切：句末强标点（。！？…）强制成条，每条 ≤18 发音字；**不要在旁白里塞长句**。
- 画面底部约 180px 是字幕安全区，关键内容不要下沉；模板已留 padding，自定义数据别超长。
- 中文标题短、狠、可断行；卡片一卡一义，desc 是补充不是正文。
- 图表标签 ≤6 字；数值必须真实、可溯源，**禁止编造数据**（无来源就用定性 metrics 或注明示例）。
- 深色科技风是当前唯一精修主题（青-紫 `#67e8f9→#a78bfa`，底 `#05070d`）；不要临时换配色体系。
- 动画只用「带绝对 delay 的有限 CSS 动画」（与虚拟时钟兼容）；不要依赖 infinite/rAF 做关键信息入场。
- SVG 缩放动画元素需要 `transform-box: fill-box; transform-origin: center`，否则绕画布原点飞位。
- 旁白文件改了内容会按 `hash(voice,rate,text)` 自动重合成；不要复用旧 id 假设音频不变。

## 4. 时长与节奏

- 时长由 `plan` 的标定模型估算（v0.3.3，86 个真实场景拟合）：发音负担=中文 1/拉丁字母 0.45/数字 1.2/句读标点 0.35 个等效单位，÷（4.0 × 语速倍率 × 音色因子；云健 `Yunjian` 因子 0.82，`+8%`→1.08）；模型略偏保守，**仍以 TTS 实测为准**，旁白改词后看 `html` 阶段真实时长再 render。
- 单支讲解片建议 30–75 秒、4–7 个场景；每个场景只讲一件事。
- 一个 bullets 场景 4 卡时旁白至少约 9 秒，否则观众读不完；旁白远超卡片信息量就拆场景。
- 讲解片允许单条字幕/信息停留 3–4 秒（收听节奏，非卡死）；QC frozen 阈值用 4s，
  但默认短视频口径 2s 的警告要在 manifest/汇报中如实说明，不得改门禁冒充全 PASS。

## 5. 产物与目录

- 工作室项目：`<评测工作区>\projects\<slug>\project.json`（项目自包含；产物在同级 `out/`）。
- 引擎与模板：`<ZHijUE_ROOT>`（改契约/模板/CLI 后跑 `npm test`）。
- 交付归档：`<产物归档目录>\<主题>-<描述>-REV-<字母>.{mp4,srt,png,html}`，REV-A 起，修订递增。
- 临时下载/缓存不进 C 盘；密钥不进项目与成片。
- 能力边界：擅长图表/信息图/字幕讲解/Logo 标题动效；**做不了写实照片与真人视频**
  （那是未来 Seedream/Seedance 类适配器的事，不要用 SVG 简笔画冒充用户要的真实影像）。

## 6. 与智灵/MCP 的关系（2026-12-29 M2 已就绪）

- 智灵主树已有通用 MCP 插槽 `mcpServers`（D48，默认空，提交 `abee881`）。
- **智觉 MCP Server 已实现并通过真机冒烟**：`src/mcp-server.mjs`（stdio，`@modelcontextprotocol/sdk@1.31.0` + `zod@4.6.6`，与智序底座 lock 同构），
  暴露 5 个工具：`zhijue_guide / zhijue_validate / zhijue_preview / zhijue_render / zhijue_job`。
  - `preview` 返回 JPEG image content（长边 1280）供导演模型看图自检；`render` 立即返回 detached 后台 job，用 `job` 轮询。
  - 冒烟/回归：`node scripts/smoke-mcp.mjs`（真实 spawn server，preview 4 帧 + 短片 render 到 QC PASS）；协议单测在 `test/mcp-server.test.mjs`。
  - **MCP Client 调用坑**：SDK `client.callTool(params, resultSchema?, options?)`——超时等选项必须放**第三参数** `undefined, {timeout}`；误把 `{timeout}` 放第二参会被当成 resultSchema，报 `v3Schema.safeParse is not a function`（与 zod 版本/图片大小无关）。
- **但尚未注册进安装版智灵**（`T:\zhixu-ling\user\config.json` 的 `mcpServers` 仍为空）：守用户「满意后再调用」门禁。M4 注册时 server 声明的 `command` 必须是 node.exe **绝对路径**、`args` 指向 `<ZHijUE_ROOT>\src\mcp-server.mjs`，并补智灵真机 WS 端到端证据（工具入表→审批→出片）。
- 当前导演宿主是 TRAE + 本契约（已安装为工作区 skill `zhijue-director`，权威源始终是本文件）。
