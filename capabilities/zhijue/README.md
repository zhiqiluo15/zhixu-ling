# 智觉 zhixu-vision

> 智序体系的 **AI 视听内容生产层**：以中立工程契约把脚本 / 笔记 / 数据变成带中文配音、逐句字幕、数据卡片与流程动画的讲解短视频（MP4）与信息视觉，并提供标准 MCP Server 供 AI 智能体调用；AI 生图、生成式视频、音乐与音视频后期等云端能力经豆包 CLI 技能矩阵接入（在开发主树演进）。
>
> 本目录是随 [智序之灵 zhixu-ling](https://github.com/zhiqiluo15/zhixu-ling) 公开的**发布快照（MIT）**，对应智觉 **v0.3.3（alpha，2026-12-30）**。完整开发主树、作者真实项目评测与更快的迭代在私有 `zhixu-vision` 仓进行；本快照可独立运行与阅读。

## 它做什么

一条确定性的「脚本 → 成片」流水线，导演（人或 AI 智能体）只写一份 `zhijue.project/v1` JSON：

```
project.json → Edge 神经配音 → WordBoundary 逐字对齐 SRT
             → 数据驱动 HTML/CSS/SVG 画面（6 类场景）
             → 虚拟时钟逐帧渲染（Chrome + ffmpeg）
             → 双-pass 响度归一 → QC 与接触印样抽帧自检
```

- **6 类场景**：`title` 标题、`bullets` 要点卡、`metrics` 指标卡、`chart` 图表（整齐刻度 + 跨量级提示）、`steps` 流程时间线（口播序号锚点分步高亮、跨场景连续编号）、`outro` 收尾。
- **中文打磨**：云健浑厚解说音色为默认；项目级**多音字纠正词典**（只改 TTS 朗读文本，不动字幕）；字幕硬切后虚词回移；标点/数字/拉丁词纳入时长标定模型。
- **质量文化**：自带 62 个 `node:test` 单测；评测采用「隔离导演出片 + 独立评审盲评 + 原子 rubric + 闭卷 Quiz」双轨基线（方法见 [`eval/REVIEW-PROTOCOL.md`](eval/REVIEW-PROTOCOL.md)，本快照含 5 道虚构/通用考题与盲评 JSON）。
- **双接口**：`zhijue` CLI（validate / plan / html / render / status / check）+ stdio **MCP Server**（`zhijue_guide / validate / preview / render / job`，preview 直接回传 JPEG 抽帧）。

## 快速开始

前置：**Node.js ≥ 20**（开发验证于 Node 24）、Windows + **Google Chrome**（`puppeteer-core` 复用系统 Chrome，不自动下载 Chromium）、可访问 **Edge TTS** 在线语音服务；`ffmpeg` 由 `ffmpeg-static` 在 `npm install` 时自备二进制。

```powershell
cd capabilities/zhijue   # 若你 clone 的是独立 zhixu-vision，则在仓库根
npm install
node bin/zhijue.mjs validate examples/zhijue-intro/script.json
node bin/zhijue.mjs plan     examples/zhijue-intro/script.json
node bin/zhijue.mjs render   examples/zhijue-intro/script.json
```

产物在工程同级的 `out/`：成片 mp4、同名 `.srt` 字幕、`*-sheet.png` 接触印样、`*.manifest.json` 探测与 QC 记录。

只出 HTML 与配音（快速看画面）：`node bin/zhijue.mjs html <project.json>`，再用
`node node_modules/html2mp4/bin/html2mp4.js snap out/<slug>.html --at 2,8,15 --sheet out/preview.png` 抽帧。

## 给 AI 智能体接入（MCP）

任意支持 stdio MCP 的客户端（智序之灵、Claude Code、TRAE 等）：

```json
{
  "mcpServers": {
    "zhijue": {
      "command": "node",
      "args": ["<你的路径>/capabilities/zhijue/src/mcp-server.mjs"]
    }
  }
}
```

工具面：`zhijue_guide`（取导演契约）、`zhijue_validate`（契约硬校验）、`zhijue_preview`（渲染指定时间点 JPEG 并以 image block 返回，供多模态自检）、`zhijue_render`（启动后台作业并返回 jobId）、`zhijue_job`（轮询状态/产物/QC）。

导演工艺契约（怎么选题、选场景、控时长、看帧自修、归档）在 [`skills/zhijue-director/SKILL.md`](skills/zhijue-director/SKILL.md)；让智能体先调用 `zhijue_guide` 或直接读该文件。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | 契约校验、时长规划、TTS、发音词典、时间轴/字幕、HTML 模板、渲染/QC、作业状态机、MCP Server |
| `bin/zhijue.mjs` | CLI 入口 |
| `skills/zhijue-director/` | 给 AI 导演的技能契约 |
| `examples/zhijue-intro/` | 可直接渲染的示例工程 |
| `test/` | 62 个单元测试：`node --test test/*.test.mjs` |
| `eval/` | 盲评协议、scorecard 聚合与语速标定脚本、5 道虚构/通用考题及独立评审 JSON（作者真实项目真题与完整记分卡未随快照发布） |
| `docs/VISION.md` | 产品定义与 L0–L5 能力分层（确定性代码画面 / 增强素材声音 / 生成式影像 / 理解质检 / 编排接入） |

## 状态与路线

当前为 **alpha（v0.3.3，2026-12-30）**：CLI 与 project 契约在 0.x 阶段可能演进；Windows 优先（核心流水线跨平台，但系统字体、Chrome 路径与产物规范需自行适配）。

路线：豆包/其他 LLM CLI 导演适配层（`zhijue direct`）→ BGM/AI 配图/本地 TTS（CosyVoice/IndexTTS）→ 作为能力包接入智序之灵（M4）→ 生成式影像片段（Seedance 等）适配器。

## 第三方组件与免责

- 依赖许可：`@modelcontextprotocol/sdk`、`zod`、`msedge-tts`、`html2mp4` 为 MIT；`puppeteer-core` 为 Apache-2.0；`ffmpeg-static` 为 **GPL-3.0-or-later**（其安装脚本下载第三方 ffmpeg 构建二进制；**本仓不包含 ffmpeg 二进制**，若将 ffmpeg 随安装包/产品再分发，须自行遵守对应构建的 GPL/LGPL 许可与源码提供义务）。
- `msedge-tts` 是非官方库，通过微软 Edge 在线语音端点合成，无 SLA，服务或接口可能变动/失效；关键生产场景建议替换为本地或已授权 TTS。
- 画面渲染使用 Windows 系统字体与系统 Google Chrome（均不由本项目分发）；「智序 / 智觉 / 智灵」为作者项目命名。
- 本项目以 **MIT License** 发布（Copyright (c) 2026 罗智奇，许可见随附 [LICENSE](LICENSE) 与智灵仓根 LICENSE）。
