# 归属与声明（NOTICE）

本文件说明智序之灵（zhixu-ling）及其随包运行时的构成、归属、许可与商标边界。所有事实均可在仓库内核查。

## 1. 构成与归属

| 部分 | 位置 | 归属 | 许可 |
|---|---|---|---|
| 智灵本体（网关 / 前端 / 桌面壳 / 测试 / 脚本） | `src/`、`web/`、`desktop/`、`test/`、`scripts/` | 罗智奇 | MIT（[LICENSE](LICENSE)） |
| 智序自有层（14 个目录，其中 10 个 npm 包） | `zhixu/` | 罗智奇 | MIT（[zhixu/LICENSE](zhixu/LICENSE)） |
| 智序运行时（预构建部署树） | `vendor/zhixu-runtime-df10282d.tar.gz`，解压到 `.runtime/zhixu/` | 自有层 + 下列底座 | 见 §2、§4 |
| DSH 底座 | 运行时内的 `@deepseek-ai/dsh-*` 与 `@deepseek-ai/cordis` | **DeepSeek** | MIT（Copyright (c) 2026 DeepSeek） |
| 第三方依赖 | npm / Rust 依赖 | 各自作者 | 各自许可 |

## 2. 与 DeepSeek Harness 的关系

智序（`@zhixu/harness`）**built on DeepSeek Harness 0.3.0-rc.3**：以该版本的官方快照为冻结底座（tag `dsh-v0.3.0-rc.3`，commit `181d6850adc0aee018af2e4d66def7f42f23e3be`，MIT），在其上叠加智序自有层与登记在案的补丁。

- 智序**不是** DeepSeek 官方产品，与 DeepSeek 无隶属或背书关系。
- "DeepSeek Harness" 是 DeepSeek 的注册商标。本项目名称不含该完整商标，仅在描述性文字中按其品牌指引真实准确地说明依赖关系。配置键沿用 `dsh.*` / `DSH_*` 命名，属缩写用法。
- 底座的许可文本与第三方声明随运行时分发，未改写（见 §4）。

## 3. 对底座的改动（补丁）

智序对 DSH 底座的改动逐条登记在 [zhixu/upstream-patches.json](zhixu/upstream-patches.json)。该文件是**机器强制校验的唯一事实源**：`zhixu/` 之外的任何改动必须与清单键集合精确相等，否则门禁 `zhixu/scripts/check-zhixu.mjs` 与 `zhixu/scripts/check-upstream-patches.mjs` 失败。

- 登记范围以 [补丁清单](zhixu/upstream-patches.json) 的 `patches`、`supportFiles`、`snapshotExpected.files` 为准；补丁、支持文件和快照文件分别登记。
- 每条补丁记录类别（`A-upstream-fix` / `B-zhixu-semantics`）、摘要、理由、对应测试与回补策略。
- 冻结策略（`policy`）：智序的创造性/增量改动只放 `zhixu/`；不日常 rebase、不跟随上游发版；上游文件删除一律拒绝；不做物理删包裁剪。
- 底座本身保持官方快照，未做物理删包裁剪。

## 4. 随包声明文件

运行时根目录（`vendor/` 解压后的 `zhixu/`，或安装版 `<安装根>\app\zhixu\`）：

| 文件 | 内容 |
|---|---|
| `LICENSE` | DeepSeek Harness 的 MIT 许可（Copyright (c) 2026 DeepSeek） |
| `LICENSE.zhixu` | 智序自有层的 MIT 许可（Copyright (c) 2026 罗智奇） |
| `THIRD_PARTY_NOTICES.md` | 底座直接依赖、官方 Claude Code platform payload closure 与 Bundled Python 发行版的第三方声明（上游生成物，勿手改） |
| `LICENSE-ATTRIBUTION.json` | 运行时依赖归属清单，395 条（`bundled` 192 / `root-mit` 181 / `vendored` 11 / `zhixu-mit` 10 / `upstream-notices` 1） |
| `THIRD_PARTY_LICENSES/` | 11 个子目录，各含 `LICENSE` 与 `SOURCE.json` |

各组件与依赖的许可分布及注意事项见 [docs/第三方许可汇总.md](docs/第三方许可汇总.md)。

## 5. 本项目

智序之灵本体以 MIT 许可发布（[LICENSE](LICENSE)，Copyright (c) 2026 罗智奇）。隐私说明见 [PRIVACY.md](PRIVACY.md)。
