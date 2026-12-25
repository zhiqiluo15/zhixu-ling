# 智序之灵 自定义（DIY）与升级支持契约

> 目的：说明用户自己改造/个性更新智灵时，哪些层由官方兜底、哪些尽力而为、哪些不支持，以及官方升级如何不覆盖用户改动。
> 状态：**v0.9.5 已实现升级前 DIY 核心文件备份与 NSIS 安装/卸载保护**；v0.9.4 已补充用户覆盖层/配置校验/完整性清单。配合对外正式版 v1（`1.x`）逐步实现；标「v1 计划」的条目尚未实现。最后核对：2026-12-20。
> 安全边界见 [MAP.md](MAP.md) §10；发版流程见 [OPERATIONS.md](OPERATIONS.md) §6。

## 1. 支持层级

| 层级 | 范围 | 官方承诺 |
|---|---|---|
| **L1 官方扩展层（兜底）** | 配置、用户数据、用户 AGENTS、用户 overlay/patch、skills/插件公开扩展点 | 官方升级保留；做兼容、迁移与测试；坏了有安全降级/回滚 |
| **L2 源码 fork（尽力而为）** | 用户 fork 仓库改代码并自行构建 | 提供 MIT 源码、构建说明、CHANGELOG/迁移说明；不保证任意分支兼容；公共 bug 修上游 |
| **L3 不支持** | 直接改安装目录 `exe`/`zhixu`/`runtime`/`node_modules`、绕过权限/审批/鉴权、来源不明插件、对外/系统级动作 | 不兜底；完整性清单会警告；NSIS 升级前会备份清单覆盖范围内的 DIY/新增核心文件，但不保证能继续运行；`zhixu`/`runtime`/`node_modules` 不在差异备份范围 |

## 2. L1 官方扩展层（当前已支持）

- **用户数据根** `%LOCALAPPDATA%\zhixu-ling`（`ZHIXU_LING_ROOT` 覆盖）：升级/卸载默认保留。
  - `config.json`：`permissionMode`、`rawLog`、`identity`、`location`、`locationContext`、`selfJudge`、`pricingPath`、超时等（字段说明见 [MAP.md](MAP.md) §4）；不要固定 `token`（轮换会失效）。
  - `data/self-judge.md`：自判开关的自定义提示词（可选文件，程序不创建；存在且非空时覆盖内置默认内部判定提示；仅 `selfJudge: true` 时生效）。
  - 自定义价格表：程序根 `pricing.json` 是官方核心文件（纳入 `install-manifest.json`，同步/升级按官方版本更新，本地修改会先备份为 `pricing.json.bak-<时间>` 再覆盖）；用户自定义价格/峰谷/节假日请把配置放到用户目录（如 `data/pricing.json`），并在 `config.json` 设 `"pricingPath": "data/pricing.json"`（相对路径相对 `config.json` 所在目录），升级不会覆盖。
  - `data/dsh-home/AGENTS.md`：**用户空间**的用户全局指令，程序不创建、不改写；用户可自行编辑或删除。
  - 工作区 `AGENTS.md`：项目级约定，跟随工作区文件。
  - 工作区文件与 `.tmp/`：智灵的日常产出。
  - `data/location.json`：用户在「位置」页保存的默认位置（升级保留）；`AMAP_WEB_KEY` 可从进程 env、`data/credentials.env` 或 `dotenvPath` 指向的 `.env` 读取（Key 不下发前端，地图走网关 `/map/static` 代理）。
- **身份自定义**：
  - 内置身份由应用自有的宿主槽位合同 `data/host-prompt.json` 提供（经 `ZHIXU_HOST_PROMPT_FILE` 交给智序装配进系统提示，内置文本属 `host.persona.identity` 槽），内容变化时才重写；内置文本由产品冻结，修改需写明理由并登记 CHANGELOG。
  - 想完全自定义身份：`config.json` 设 `"identity": false`，在 `data/dsh-home/AGENTS.md`（全局）或工作区 `AGENTS.md` 写自己的身份与规则。
- **用户覆盖层 `data/user.patch.yml`（已实现，v0.9.4）**：程序不创建不修改；若存在且为文件，会作为 `--patch` 传给上游智序，可用于覆盖/追加 `system-prompt`、persona 与智序插件配置；`identity: false` 时仍单独生效。注意 overlay 对同一 `id` 的 `config` 是整块替换，改动前请先读智序当前生效的配置。
- **上游 profile 用户层**：`data/dsh-home/profiles/acp/cordis.patch.yml` 为智序原生用户 patch；`profiles/acp` 由智灵用智序 `--dump-config` 生成（仅接受智序 profile，不复制 `~/.dsh` 模板），请勿手工换成非智序 profile。要改系统提示请用 `data/user.patch.yml`。
- **安全默认**：对外模板默认 `workspace-write`、`rawLog: off`；用户自行改为 `danger-full-access` 属用户选择（风险自负）。
- **程序文件完整性清单（v0.9.4）与升级前备份（v0.9.5）**：程序根 `install-manifest.json` 记录核心运行文件（exe、根 `package*.json`/`pricing.json`/`config.example.json`/安装卸载脚本，以及 `src/**`、`web/**`、`scripts/**`）SHA-256；网关启动时比对并在日志警告、`/health` 暴露 `installIntegrity`（`ok / modified / unverified / invalid`）。NSIS 安装时会把实际 `UserRoot`（`ZHIXU_LING_ROOT` 优先，否则读 HKCU `Software\ZhixuLing\UserRoot`）记录到 HKCU，供以后不带环境变量升级/卸载时找回；`/NOREGISTRY` 的隔离测试不写也不读该项。升级覆盖前，`backup-local-modifications.ps1` 会把上述范围内被修改、新增或旧清单未记录的文件复制到 `<userRoot>/install-backups/<17 位时间戳>[-n]/files/`，并写 `backup-report.json`；与旧清单一致的文件不备份。备份失败会中止升级，确认新版稳定后可手动删除旧备份。DIY 修改后也可用 `node scripts/install-manifest.mjs build <程序根>` 或 `sync-installed.ps1` 重建清单（注意：重建为“官方”哈希后，下一次升级不会再把这些文件视为本地修改）。
- **更新检查开关（v0.9.5）**：`config.json` 的 `updates.enabled=false` 可关闭手动检查；`updates.url` 为空时不发请求。该设置只影响版本查询，不影响升级安装本身。

## 3. L1 计划（v1 前/随 v1 实现，尚未可用）

- **身份自定义模式**：`identity: "builtin" | "off" | "custom"`（或保留布尔 + 用户层文件），支持「保留内置 + 用户追加」。
- **配置校验/坏用户 patch 隔离（已实现，v0.9.4）**：`config.json` 非法 JSON/字段类型范围错误会明确报错并提示修正（不自动改写）；`data/user.patch.yml` 导致上游启动失败会自动去掉用户 patch 重试并在 transcript 发 `user_patch_failed` note。
- **配置 schema 版本与迁移、安全模式/回滚**：待 v1 实现。
- **升级安全（v0.9.5 已完成“备份后覆盖”，尚未做跳过/自动回滚）**：NSIS 安装器保留用户数据，按旧清单备份被修改/新增的核心文件后覆盖；`updates.enabled` 可关闭版本检查，自定义更新源必须为 HTTPS。尚待实现：自动更新器根据清单提示/跳过/另装、下载包哈希或签名校验、一键回滚上一完整版本。当前回滚需自行保留旧安装包/目录与用户数据备份。
- **公开 DIY 资料**：源码构建说明/源码包、`scripts/sync-installed.ps1` 随公开包提供（本地改完同步到安装目录、自动重启）。

## 4. 安全红线（任何层级都不允许）

- 修改权限/审批/鉴权/ACL/凭据/内置身份源/审计日志/已安装程序与依赖完整性/对外动作（见 MAP §10）。
- 运行中的智灵不能自己提权、关审批、替换安装目录、改审计/账本；只能由用户通过界面/配置操作，或走开发/构建/发版流程。
- 用户 DIY 修改导致的兼容或安全后果由用户承担；回退官方包可恢复。

## 5. 升级兼容承诺

- 官方版本升级保留用户数据根（`%LOCALAPPDATA%\zhixu-ling`）与 L1 扩展层；NSIS 升级另外备份清单范围内的 DIY 程序文件，但不承诺把备份自动合回新版；数据格式变化提供自动迁移与备份，并在 CHANGELOG 说明。卸载默认保留数据，只有显式选择/`/PURGEDATA` 才删除；删除前会校验目录确有智灵 `config.json` 或 `data/` 运行标记，并拒绝盘根、主目录、AppData 根、安装目录本身或安装目录的父目录。
- 官方只保证「官方发布版本 + L1 扩展层」组合；L2 fork 需自行合并上游变更并验证。
- 反馈与修复：官方缺陷修上游；L1 兼容问题按发版流程修复；L2 尽力而为；L3 不支持。
