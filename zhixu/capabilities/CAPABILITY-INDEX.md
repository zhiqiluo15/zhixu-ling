# 智序能力索引（按需加载）

核心工具（文件读写/编辑、PowerShell/Bash、文件搜索、todo、jobs）已常驻，无需加载。其余能力包默认不加载；需要时调用 `use_capability`：
- 不带参数：列出全部能力包
- `query`：按需求描述匹配候选
- `name`：加载对应能力包；`name` + `unload: true` 卸载

加载只开放能力，不提升权限；高风险调用在非 danger-full-access 档位下逐次请求审批，拒绝/超时按拒绝处理。

## 能力包

### web（网页抓取）
- 摘要：联网读取公开网页正文（web_fetch），适合查阅文档、URL 资料与在线说明。
- 提供工具：web_fetch
- 风险：medium；权限类：network
- 成本：约 1 个工具 schema（web_fetch）
- 触发词：网页、链接、URL、抓取、fetch、资料、官网、文档、搜索网页

### skills（技能库）
- 摘要：从项目/用户技能目录按需加载技能说明（skill 工具与技能目录）。
- 提供工具：skill
- 风险：low；权限类：read
- 成本：约 1 个工具 schema（skill）+ 技能目录上下文
- 触发词：技能、skill、skills、SKILL.md、工作流手册、流程说明

### browser（浏览器操作）
- 摘要：网页/标签自动化：CDP 隔离浏览器或扩展桥接管本机真实标签（含登录态），覆盖点击/输入/上传下载/弹窗/截图。
- 提供工具：browser_open, browser_goto, browser_tabs, browser_snapshot, browser_click, browser_type, browser_extract, browser_screenshot, browser_download, browser_upload, browser_dialog, browser_close
- 风险：high；权限类：browser
- 成本：12 个 browser_* 工具 + 浏览器进程/扩展桥
- 触发词：浏览器、网页操作、点击页面、填表、截图、browser

### subagents（子代理）
- 摘要：委派独立子任务给子代理（subagent 工具，独立上下文并行处理）。
- 提供工具：subagent
- 风险：high；权限类：delegate
- 成本：约 1 个工具 schema（subagent）+ 子代理运行时服务
- 触发词：子代理、subagent、委派、并行、拆分任务、独立调查、delegate

### repo-survey（仓库概览）
- 摘要：一次调用统计目录/仓库规模：文件数、字节、LOC、测试文件数、扩展名/目录分布、清单文件与最近提交（git ls-files，自动排除 node_modules 等忽略项）。
- 提供工具：repo_survey
- 风险：low；权限类：read
- 成本：约 1 个工具 schema（repo_survey）
- 触发词：仓库、项目结构、代码统计、LOC、文件数、概览、项目规模、技术栈、repo、survey

### everything（全盘文件定位）
- 摘要：跨盘、工作区外按文件名/路径/扩展名/日期快速定位本机文件（读取 Everything 索引，只返回路径元数据，不读内容）。
- 提供工具：everything_search
- 风险：high；权限类：filesystem-index
- 成本：约 1 个工具 schema（everything_search）+ 本机 Everything 进程/索引
- 触发词：全盘、电脑上、在哪、找文件、文件位置、跨盘、安装包、下载、截图、everything

### local-model（本机小模型）
- 摘要：把自包含文本子任务（摘要/分类/抽取/改写/草稿）委派给本机 Ollama（默认 qwen3.5:4b，数据不出本机）。
- 提供工具：local_model_list, local_model_complete
- 风险：low；权限类：local-compute
- 成本：约 2 个工具 schema（local_model_list/local_model_complete）+ 本机 Ollama 推理（冷加载可能数十秒）
- 触发词：本地模型、本机模型、Ollama、小模型、离线、隐私、摘要、分类、信息抽取、改写、草稿、qwen

## 模式预设
- smart：默认：核心读写/执行/搜索工具 + 能力入口指针与按需索引，其余按需加载
- core：最小问答：核心工具 + 能力入口（仍可加载能力包补救）
- builder：构建向：核心工具 + 能力入口，按需加载技能/子代理
- research：调研向：预加载网页抓取（预加载：web）
- full：全量：预加载全部能力包（对照/兜底档）（预加载：web, skills, browser, subagents, repo-survey, everything, local-model）
