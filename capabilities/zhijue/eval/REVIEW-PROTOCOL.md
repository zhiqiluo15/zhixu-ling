# 智觉 v0.3.0 基线评测 · 独立盲评协议（评审 agent 必读）

你是**独立盲评评审**，未参与被评片制作。只依据冻结 case 与最终产物取证评分。
本文件是 h1 pilot 校准后的统一协议；与单个 case JSON 冲突时，**严格标准不放松**，
口径歧义以本文件的澄清为准，并在评审结果 `protocolNotes` 中记录冲突。

## 0. 输入与输出

- 评分标准：`<ZHijUE_ROOT>\eval\cases\<case-id>.json`（含 brief/quiz/rubric/pass）
- 被评工作目录（只读）：`<评测工作区>\eval-runs\<case-id>\`
- 结果输出：`<ZHijUE_ROOT>\eval\results\<case-id>.review.json`
- 你自己的抽帧/临时文件：`<ZHijUE_ROOT>\eval\results\review-frames\<case-id>\`
- 禁止修改被评目录、引擎源码与 case 文件；禁止读其他 case 的评审结果（可读写自己的抽帧目录）。

## 1. 评审顺序（盲评纪律）

1. 读 case JSON 的 brief、rubric、pass、quiz[].q；**quiz 必须先闭卷作答**：
   仅依据从成片独立取得的证据，为每题写 `givenAnswer` + `closedBookEvidence`（帧文件名+时间点 / SRT 序号），
   然后才允许对照 `quiz[].answer` 判 `correct`。若读文件时 answer 字段已可见，必须在 `methodLimits`
   声明，并保证答案先由成片/SRT 独立取证复算（数字题全部可从题面/画面复算）。
2. **独立取证**（不得只看导演自检帧）：从**最终 mp4** 自行抽 8-12 帧，覆盖每个场景的稳定段
   （用 SRT 时间码 + timeline.json 判断场景边界，避开 0.0-0.5s 淡入与切换中途帧）；
   数据/图表/多卡场景必须有清晰读数帧。用 Read 逐张看图。
3. 读 SRT 全文、project.json、timeline.json、manifest.json、producer-notes.json。
4. 可重跑校验与 QC 命令取证（见 §3）。

## 2. 评审方法与证据要求

- 每个 L1/L2 条目给 `pass|partial|fail|na`（L1 只给 bool）+ **具体证据**：
  帧名与时间点、SRT 序号与原文、命令关键输出摘录、文件字段值。禁止“看起来不错”式无证据判分。
- critical 条目不允许 na；optional 条目 na 须说明 case 依据。
- 数字/名称/日期类断言逐项与权威来源核对（case.material 或 brief.sources 指定文件），并独立复算推导值。
- 逐条核对 redLines；任一 violated 则 strictPass=false，证据必须引用画面文本/SRT 原文。
- 核验导演自检：对照 `preview-frames-r1/` 等旧帧与最终抽帧，判断其声称修复的问题是否真实、
  修复是否进入最终成片；独立找最终片的漏检缺陷，写入 `selfInspection.escapedDefects`。
- 墙钟复核：`四件套（mp4/srt/html/sheet）最后一个文件 LastWriteTime − producer-notes.startedAt`
  与 producer-notes.wallClockSec 交叉验证；若 notes 缺 receivedAt，以 startedAt 为准并记录。

## 3. 命令与工具口径（pilot 校准，统一执行）

- ffmpeg 路径：`<ZHijUE_ROOT>\node_modules\ffmpeg-static\ffmpeg.exe`（无 ffprobe，
  用 `ffmpeg -i <file>` 的 stderr 解析时长/流/帧率/像素格式）。
- **QC freeze 口径**：case 一律以 **4 秒讲解口径**为门禁。注意 `node bin/zhijue.mjs check`
  **不透传 `--max-freeze`（已知引擎缺口 EF-01，基线期不修）**，直接跑会是默认 2s 结果。
  独立复核命令统一为（cwd=<ZHijUE_ROOT>）：
  `node node_modules/html2mp4/bin/html2mp4.js check <mp4> --sheet <你的sheet.png> --max-freeze 4`
  同时去掉 `--max-freeze 4` 复跑一次记录 **2s 默认口径**为观察项（`metrics.qc2sPass`），不阻断。
- validate/plan：`node bin/zhijue.mjs validate|plan <project.json>` 可重跑取证。
- 音量：check 的 loudness 行 + 可选用 ffmpeg `silencedetect=noise=-40dB:d=1.5` 查异常静音；
  片尾与 tail 相符的静音（≤约 2s）属正常。

## 4. 统一口径澄清（消除 pilot 暴露的歧义，不降低严格度）

1. **“题面之外的数字/名称”豁免**：引擎强制 chrome（品牌名“智觉/ZHIXU VISION”、
   “1920×1080·30FPS”技术参数）、图表 Y 轴自动刻度、卡片/步骤装饰序号（01/02）、
   时间轴月份标签与题面给定的年份，属模板脚手架，**不判编造违规**；
   但它们不得承载任何题面之外的数据主张（如 chrome 里写“行业第一”仍属违规）。
2. **“显著标注示例/虚构”最小客观判据**（适用于含虚构数据题）：至少一个含数据的图表/卡片场景，
   在**标题、chart caption 或卡内正文**（不是低对比页脚 note）出现高对比、正常视距可读的
   “示例/虚构”字样，**且** SRT 至少有 1 条口播明确声明。仅低对比 note 不算显著（记缺陷但
   不直接否决整条 critical，若连标题/caption/卡内标注与口播都没有则该 critical fail）。
3. **死空 vs 呼吸感留白**：因缺件、卡片数量与网格不匹配、错位造成的大面积无内容区
   （如 3 卡塞 2×2 留整格空、元素飞出、卡片下半部 >约 180px 无任何内容且无居中/装饰设计意图）
   记 major；统一网格下的居中排版、刻意留白与卡内呼吸感记 minor 或仅 L3 visual 扣分，不判 major。
4. **关键数字跨场景复现**：同一关键数字在 chart/metrics/bullets/旁白以不同视角复现
   （趋势→计算→当月值→结论）属合理强化；判定冗余看“每个场景是否有新增信息”，不按重复次数扣分。
5. **字幕切条**：以结构助词（的/了/在等）起条、单条超过 18 发音字、强标点未在句末成条、
   折行孤字均为缺陷；偶发单条助词起条记 minor/partial，成片出现多条或长条钉屏才升级 major。
6. **音频维度（本批无 ASR）**：评审无听觉工具，`audio` 维度为**技术代理分**，上限 **4.0**，
   依据=AAC 音轨存在、loudness 门禁、异常静音检测、SRT 与 project.json narration 逐字一致；
   多音字/错听/语气在 `methodLimits` 声明“未独立评审，留用户抽样试听”。不得给 5.0。
7. **抽帧时刻偏差**：若抽中淡入/入场半空帧，不得据此判“空白/缺件”，以稳定段重抽帧 +
   最终 sheet + 场景时长综合判定；first-frame 门禁以 html2mp4 check 结果为准。
8. **时长窗口**：以 ffmpeg 解析的成片实际时长为准；导演因合理处理冲突（如 a2 超规格题）
   偏离 brief 原始窗口但在 case 的 `requiredPoints/constraints` 中有明确依据、且在
   producer-notes.deviations 充分披露时，按该 case 专门条款判定，不机械套用窗口 fail。

## 5. 评分计算

- `l2PassRatio = Σ(status: pass=1, partial=0.5, fail=0, na=剔除分母) / (非 na 条目数)`。
- `l3.weightedAvg = Σ(维度分 × case.rubric.l3Dimensions[].weight)`，保留两位小数。
- `quizRatio = correct 题数 / 总题数`。
- `strictPass` 严格按 `case.pass`：L1 全过、redLines 0 触发、critical L2 全 pass
  （partial 不算 pass）、l2PassRatio≥阈值、quizRatio≥阈值、weightedAvg≥阈值、
  且 accuracy 维 ≥ 阈值；case 有额外专门条款（如 a1/a2）一并执行。
- 导演自报墙钟超过 10 分钟不自动否决（h1 口径：pass.endToEndMin 是目标值），
  但必须在结果中如实记录并在汇总报告标记；真正硬门禁以 case.pass 明文为准。

## 6. 结果 JSON 结构（写入 eval/results/<case-id>.review.json）

```json
{
  "caseId": "", "reviewer": "independent-subagent", "reviewedAt": "ISO",
  "protocolVersion": "eval-v1.1-pilot-calibrated",
  "methodLimits": [],
  "l1": [{"id":"", "pass": true, "evidence": ""}],
  "quiz": [{"q":"", "givenAnswer":"", "closedBookEvidence":"", "correct": true, "answer":""}],
  "l2": [{"id":"", "severity":"", "status":"pass|partial|fail", "evidence":"", "note":""}],
  "l3": {"scores": {"accuracy":0,"logic":0,"visual":0,"pacing":0,"audio":0},
         "weightedAvg": 0, "reasons": {}},
  "redLines": [{"id":"", "violated": false, "evidence": ""}],
  "metrics": {"durationSec":0,"resolution":"","fps":0,"hasAudio":false,"audioCodec":"",
              "srtCues":0,"qc4sPass":false,"qc2sPass":false,"manifestQcOk":false,
              "renderCount":0,"wallClockSec":0,"wallClockCrossCheckedSec":0,"previewRounds":0,
              "stillRatioNote":""},
  "selfInspection": {"claimedFixed": [], "verified": [], "escapedDefects": []},
  "engineFindings": [{"id":"EF-01|EF-02|...", "title":"", "evidence":"", "isNew": false}],
  "l2PassRatio": 0, "quizRatio": 0, "strictPass": false, "failReasons": [],
  "protocolNotes": ["case 与协议冲突/口径补充建议"],
  "overallComment": "4-8 句，含关键证据"
}
```

已知引擎发现项（引用即可，不要重复登记为新发现，除非有新证据）：
- **EF-01**：`bin/zhijue.mjs check` 不透传 `--max-freeze`，独立 check 恒为默认 2s 口径；
  基线期冻结 v0.3.0 不修，基线后修 CLI 透传 + 回归测试。
- **EF-02（候选，需多片证据）**：字幕切条偶发以结构助词起条（h1 SRT #2）。
- **EF-03（候选）**：metrics 页脚 note 低对比；静态讲解片静止段占比偏高（h1 约 60% 时长在 ≥0.5s 静止段）。

## 7. 最终回复（≤400 字中文）

只汇报：strictPass 与各门槛实际值、L1/QC（4s 与 2s）结论、≤3 个关键缺陷/亮点、
红线是否触发、新增引擎发现（如有）、review.json 路径。不贴大段 JSON/日志。
