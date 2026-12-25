# 变更记录

版本号遵循语义化版本（主版本.次版本.修订号）。开发期的 `1.3.0-dev.*` 迭代全部合并为 `1.0.0` 首个公开基线；实现细节以 `docs/MAP.md`（实现地图）与 `docs/DECISIONS.md`（决策台账）为准。

## [Unreleased]

尚无变更。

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
