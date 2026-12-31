# 智序之灵 运行维护手册（OPERATIONS）

> 启停、重启、上游（智序）升级、备份迁移、故障排查与验证。最后核对：2026-12-31（v1.2.0 语音闭环发布：D62 本地语音输入、D63 对话朗读、生产依赖清单打包与网关重启卡死修复）。
> 原理与模块见 [MAP.md](MAP.md)；设计取舍见 [DECISIONS.md](DECISIONS.md)；已知限制见 [已知限制.md](已知限制.md)。

## 1. 首次安装与启动

### 1.0 全新检出 / 新机器

```powershell
Set-Location <仓库根>
node scripts/setup.mjs          # 检查 Node ^24.22.3 || >=26.13.1；安装根依赖；校验 dsh.bin 指向智序（@zhixu/* 包，不代为安装上游）；由 config.example.json 生成 config.json
node scripts/setup.mjs --check  # 只读检查前置是否齐全
```

- 用户配置与数据根目录默认是 `%LOCALAPPDATA%\zhixu-ling`（`ZHIXU_LING_ROOT` 可覆盖；`--config` / `ZHIXU_LING_CONFIG` 可单独指定配置文件）。setup 生成的 `config.json` 在这里（模板 `config.example.json` 默认 `workspace-write`、`rawLog: off`）；若已有自用 `config.json`（例如 `danger-full-access`），setup 不会覆盖。
- 旧版本放在仓库根的 `config.json` / `data/`：首次启动（网关或桌面壳）会**复制**到 `%LOCALAPPDATA%\zhixu-ling\` 并写 `.legacy-migration.json`，旧目录保留作备份；目标目录已初始化时绝不覆盖。
- 隔离目录 `data/dsh-home` 里没有 profile、或残留的不是智序 profile 时，网关的 `prepareDshHome` 会用 `config.json` 的 `dsh.bin` 运行智序 `--profile acp --dump-config` 生成；不会复制 `~/.dsh` 的模板。`dsh.bin` 未配置或指向的不是智序时，会话启动会报明确错误。
- Windows PowerShell 默认执行策略会拦截 `npm.ps1`（「禁止运行脚本」），`npm` 命令改用 `npm.cmd`（`npm.cmd start` / `npm.cmd test` 等）；`node scripts/setup.mjs` 内部走 `cmd`，不受影响。
- 仍需手动提供 DeepSeek API Key（设置弹窗或 `data/credentials.env`）；构建桌面壳需要 Rust 工具链。

### 1.1 正常启动

- **NSIS 安装版（推荐，v0.9.5 起）**：运行 `智序之灵-<版本>-setup.exe`，默认 per-user 安装到 `%LOCALAPPDATA%\Programs\zhixu-ling`，无需管理员权限；桌面与开始菜单快捷方式直接指向 `zhixu-ling.exe`（图标指向 `<userRoot>\data\desktop-icon.ico`，随主题同步）。安装/升级前自动关闭目标目录中的应用，升级前把旧安装中被修改/新增的核心文件备份到 `<userRoot>\install-backups\`，再替换程序文件；`post-install.ps1` 不改动已有 `config.json`（`dsh.bin` 需自行指向智序；首次安装由模板生成）。卸载从「设置 → 应用」或 `Uninstall 智序之灵.exe` 执行，默认保留配置与数据；静默卸载 `/S` 默认保留，显式 `/PURGEDATA` 才删除。
- **旧目录包安装脚本**：运行 `安装-智序之灵.cmd`（即 `scripts/install-local.ps1`），卸载用 `卸载-智序之灵.cmd` / `scripts/uninstall-local.ps1`（默认保留数据，`-PurgeData` 才删除）。`.ps1` 必须为 UTF-8 BOM，兼容 Windows PowerShell 5.1。
- **开发/仓库启动**：快捷方式或 `desktop/start-zhixu-ling.ps1` → `desktop/src-tauri/target/release/zhixu-ling.exe`（PowerShell 启动器规避未签名 exe 的 SmartScreen）。壳启动时按运行位置自动查找程序目录（exe 同目录、`resources/`、工作目录或编译期路径；`ZHIXU_LING_APP_ROOT` 可覆盖）；配置/数据在用户目录 `%LOCALAPPDATA%\zhixu-ling`（`ZHIXU_LING_ROOT` 覆盖）。
- 壳按 `ZHIXU_LING_NODE` → `<程序根>\runtime\node\node.exe` → PATH `node` 的顺序选择 Node，再以 `src/main.ts --config <userRoot>/config.json` 拉起网关。完整发布包自带 Node `24.22.3`，目标机器无需预装；源码开发要求 PATH Node `^24.22.3 || >=26.13.1`。不通过壳时也可手动启动网关：

```powershell
Set-Location <源码目录>\zhixu-ling
node src/main.ts   # 未显式 --config 时使用 <userRoot>/config.json
```

### 1.2 热刷新与重启（改前端/网关/桌面壳后）

- **只改了 `web/` 前端资源**：优先用前端热同步，不停止网关：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File T:\mostidea\zhixu-ling-v1\scripts\sync-installed.ps1 `
  -WebOnly -InstallDir T:\zhixu-ling\app -UserRoot T:\zhixu-ling\user
```

  该命令只镜像 `web/`、重建 `install-manifest.json`，再由 `scripts/reload-ui.mjs` 经认证 WS 发 `ui.reload`；空闲窗口会暂存输入草稿并自动刷新。若有活动轮次，网关返回 `session_busy`，文件已同步但不打断任务，等轮次结束后手动刷新即可；加 `-NoReload` 可只复制不通知。
- **改了 `src/` 网关代码、`scripts/` 运行脚本或 `config.json`**：必须重启网关进程（重启应用最省事）。推荐带空闲等待，避免强杀正在运行的轮次：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File T:\mostidea\zhixu-ling-v1\scripts\sync-installed.ps1 `
  -NoBuild -Restart -WaitForIdle -IdleTimeoutSec 900 `
  -InstallDir T:\zhixu-ling\app -UserRoot T:\zhixu-ling\user
```

  `-WaitForIdle` 会在关闭应用前调用 `scripts/update-preflight.mjs --wait` 轮询认证 WS `update.preflight`；若超过 `-IdleTimeoutSec` 仍有活动轮次，脚本停止且不关闭/强杀进程。需要立即重启并确认可中断时，可去掉 `-WaitForIdle`（保留旧行为：先请求窗口关闭，超时后结束进程树）。也可单独预检：

```powershell
node T:\zhixu-ling\app\scripts\update-preflight.mjs --user-root T:\zhixu-ling\user
# 0=空闲可重启；3=仍有活动轮次；加 --wait --wait-timeout-ms 900000 --interval-ms 2000 可等待
```
- **新壳已支持看护重启后，只改 `src/` 网关、`scripts/` 或 `web/`**：优先用网关原地重启，不关闭桌面窗口：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File T:\mostidea\zhixu-ling-v1\scripts\sync-installed.ps1 `
  -GatewayOnly -WaitForIdle -IdleTimeoutSec 900 `
  -InstallDir T:\zhixu-ling\app -UserRoot T:\zhixu-ling\user
```

  该命令同步网关/前端/脚本/文档与根运行文件、重建 manifest，先等待活动轮次结束，再调用 `scripts/restart-gateway.mjs --wait`；网关广播 `ui.reload` 后以退出码 42 退出，Rust 看护线程用同一用户根重新拉起 Node，CLI 轮询 `/health.pid` 确认进程切换。也可单独触发：

```powershell
node T:\zhixu-ling\app\scripts\restart-gateway.mjs --user-root T:\zhixu-ling\user --wait
```

  注意：首次部署“Rust 看护重启”本身时，旧 `zhixu-ling.exe` 还没有看护线程，必须先按下方 Rust 流程完整构建并重启一次；之后才能使用 `-GatewayOnly`。`-GatewayOnly` 不复制 `desktop/src-tauri/**`、runtime 或 `node_modules`。
- **改了 Rust 壳（`desktop/src-tauri/src/main.rs`）**：先停止应用再 `cargo build --release --manifest-path desktop/src-tauri/Cargo.toml`（运行中的 exe 会锁住文件导致链接失败），构建通过后重启。
- 停止应用（自动化/命令行场景）：

```powershell
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'zhixu-ling.exe' -or
  ($_.Name -eq 'node.exe' -and ($_.CommandLine -match 'zhixu-ling\\src\\main\.ts' -or
    $_.CommandLine -match 'dsh-0\.3\.0-rc\.3.*--profile\s+acp'))
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
```

- 重新启动（经验：从自动化 Shell 用 `Start-Process` 会挂在工具进程树下被回收；`explorer.exe <快捷方式>` 曾只留下 `explorer.exe /factory,{75dff2b7-…}` 进程而未拉起应用。可靠方式是临时计划任务以当前交互用户直接启动 exe，用完注销）：

```powershell
$exe = '<源码目录>\zhixu-ling\desktop\src-tauri\target\release\zhixu-ling.exe'
$action = New-ScheduledTaskAction -Execute $exe -WorkingDirectory '<源码目录>\zhixu-ling'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(10)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'ZhixuLing-Launch-Tmp' -Action $action -Trigger $trigger -Principal $principal -Force
Start-ScheduledTask -TaskName 'ZhixuLing-Launch-Tmp'
# 启动后单独检查进程与端口，然后：
Unregister-ScheduledTask -TaskName 'ZhixuLing-Launch-Tmp' -Confirm:$false
```

- 重启后确认（分开一次命令，等待几秒）：

```powershell
(Invoke-WebRequest -Uri 'http://127.0.0.1:8787/health' -UseBasicParsing -TimeoutSec 5).Content   # {"ok":true,...}
$data = if ($env:ZHIXU_LING_ROOT) { Join-Path $env:ZHIXU_LING_ROOT 'data' } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling\data' }
Get-Content (Join-Path $data 'desktop-shell.log') -Tail 8 -Encoding UTF8                           # page load: Finished / theme applied
Get-Content (Join-Path $data 'desktop-gateway.log') -Tail 8 -Encoding UTF8                         # listening / 智序上游
```

### 1.3 低完整性/权限注意

- 桌面壳若从低完整性环境（如被 DSH 沙箱标过低完整性标签的目录）启动，会无法写 `~/.dsh`、`%LOCALAPPDATA%` 与部分目录。仓库已配置 `dshHome=data/dsh-home`、`webview2` 显式目录、上游 TEMP 指到 `data/upstream-tmp`，且 `zhixu-ling` 目录保持 Medium 完整性标签。
- 网关启动时会自动收紧 `data/` ACL（仅当前用户/SYSTEM/Administrators）。勿手动把 `data` 改回继承 Users；若以低完整性运行导致启动失败，优先用正常权限（计划任务同一账户）重启。

## 2. 智序运行时升级流程（独立任务）

智灵只接智序（`@zhixu/harness`，ACP 扩展协议 `_meta.zhixu.protocol === 1`），不再支持 DSH。安装包内置的运行时版本是 `0.1.0`；升级运行时跟随智灵发版或单独替换 `zhixu/` 目录。

### 2.0 从零准备智序整树（不依赖智序仓库归档）

智灵仓库只带智序自有层 `zhixu/` 与预构建 runtime，**不含上游整树**（`packages/` 约 331 MB）。要重建 runtime 时，用下面的路径从公开上游 + 仓库内补丁自足重建：

1. 取上游冻结基线（公开 MIT 仓 `deepseek-ai/deepseek-harness`）：
   ```powershell
   git clone https://github.com/deepseek-ai/deepseek-harness.git
   git -C deepseek-harness checkout --detach 181d6850adc0aee018af2e4d66def7f42f23e3be
   ```
2. 在干净的冻结基线上检查并应用同一版本的重建补丁。以下命令从智灵仓库根执行，假定上一步克隆到其子目录；也可将目标改为外部干净目录。
   ```powershell
   $patch = (Resolve-Path ./zhixu/upstream-baseline.patch).Path
   git -C deepseek-harness apply --check $patch
   if ($LASTEXITCODE -ne 0) { throw "基线与补丁不匹配" }
   git -C deepseek-harness apply $patch
   ```
3. 放入智序自有层：把智灵仓库的 `zhixu/` 复制到整树根，排除仅用于传递补丁的 `upstream-baseline.patch`。
4. 在重建的 deepseek-harness 根目录安装项目依赖后，跑门禁确认与登记一致：
   ```powershell
   node zhixu/scripts/check-upstream-patches.mjs
   node zhixu/scripts/check-zhixu.mjs
   ```
5. 然后按下面第 1 步构建 runtime。

**重建证据（2027-01-01）**：v1.2.1 标签附带的旧补丁只含 160 个路径，不能完整重建其内置运行时。请使用本次修订后的补丁与配套自有层。针对 `df10282d`，登记表有 26 项补丁、35 项支持文件和 109 个快照，`pnpm-lock.yaml` 跨类重复，去重后 169 个路径。隔离 Git 索引从 `181d6850` 应用补丁后，与目标提交排除 `zhixu/` 的树比较无差异；自有层另按 Git 对象逐文件核对。这里验证源码还原，不声称重新构建的二进制逐字节相同。

**后续更新**：在智序仓以运行时对应的确切提交导出 `git -c diff.suppressBlankEmpty=true diff --no-ext-diff --no-color --abbrev=8 --output=<补丁绝对路径> dsh-v0.3.0-rc.3 <运行时提交> -- . ':(exclude)zhixu'`。核对 `zhixu/upstream-patches.json` 的路径并集，在干净基线执行 `git apply --check` 后实际应用，比较整树内容。仅通过路径检查不能排除同名文件内容陈旧。

1. **构建新的智序运行时**（在智序仓库 `zhixu-harness` 根执行；产物自包含，扁平约 257 MB）：
   ```powershell
   node zhixu/scripts/build-runtime.mjs --out <空目录>
   # 等价于 pnpm run build:lib:host → pnpm --filter @zhixu/runtime deploy --prod --optional → 写包内 tsconfig.json / runtime.json 并自检 --version → 扁平化链接并写 junctions.json / ensure-links.mjs
   ```
   或直接使用新版智灵安装包内置的 `zhixu/`。
2. **先核对兼容性**：
   - 新运行时 `zhixu/runtime.json` 的 `version`；智灵握手会校验 `_meta.zhixu.protocol === 1` 与 `_meta.zhixu.features`（`telemetry.usage` / `telemetry.compaction` / `permission.sync`）。
   - 若智序协议/事件形状变化，改 `src/zhixu-ext.ts` 及邻接逻辑并补测试（`test/zhixu-ext.test.ts`）。
3. **跑真实路径冒烟**（9 步，含审批、取消、冷启动、权限切换；用候选 bin/version，不先改 config；需要 API Key，临时从环境变量给 `DEEPSEEK_API_KEY`）：
   ```powershell
   Set-Location <源码目录>\zhixu-ling
   node scripts/smoke-real-paths.mjs --bin <新运行时>/node_modules/@zhixu/harness/bin/zhixu.mjs --version <新版本>
   ```
   全部 PASS 才继续；任何失败先修兼容/回退旧运行时。
4. **切换指针**：升级安装包（自动替换 `zhixu/` 并把仍指向内置路径的 config 的 `dsh.version` 同步为新版本）；或手动替换安装目录 `zhixu/` 后改 `config.json` 的 `dsh.bin` 与 `dsh.version`（临时验证可用 `DSH_BIN`/`DSH_VERSION` 环境变量；环境变量优先于配置）。
5. **重启应用**，检查 `/health`、`desktop-gateway.log` 的 `智序上游: <版本> @ <bin>` 行、旧会话 resume 正常、状态栏 telemetry（缓存/速度）有数据。
6. **补记录**：更新 `CHANGELOG.md` 与受影响文档；如协议/夹具变化，更新 `fixtures/` 与测试。

## 3. 数据备份与迁移

用户数据位于 `%LOCALAPPDATA%\zhixu-ling`（旧版本仓库根 `config.json`/`data/` 仅作迁移备份，不再更新）。备份前**先停止应用**，避免 `events.jsonl` 与智序会话数据写入被截断。

| 是否备份 | 路径 | 说明 |
|---|---|---|
| 必须 | `config.json` | 网关配置（无密钥；含 dsh 路径、权限、rawLog） |
| 必须 | `data/sessions/` | 壳侧真相：meta、events（旧 `raw.jsonl` 可忽略） |
| 可选 | `data/location.json` | 默认位置（名称/地址/经纬度/`source`/`accuracy`），仅 `config.json` 的 `location: true` 时使用；开启后打开应用会用 Windows 系统定位自动刷新（`source: "system"`），手动搜索为 `manual`；升级保留，删掉后下次打开会自动重新定位。是否把它注入提示词另由 `locationContext` 控制（默认 `false`） |
| 可选 | `data/self-judge.md` | 自判开关的自定义提示词（可选，程序不创建；存在且非空时覆盖内置默认提示，截断到 8000 字）；仅 `selfJudge: true` 时被读取，关闭时保持原样不启用 |
| 可选 | 自定义价格表（`pricingPath` 指向的文件，如 `data/pricing.json`） | 用户自定义计费价格/峰谷规则；程序根 `pricing.json` 是官方核心文件、随更新覆盖（本地修改会被 `sync-installed.ps1` 先备份为 `pricing.json.bak-<时间>`）；自定义请放用户目录并改 `pricingPath` |
| 必须 | `data/dsh-home/` | 上游会话日志与 profile（影响 resume 与权限同步）；`AGENTS.md` 是**用户空间**（用户全局指令，程序不自动创建/修改；旧版内置受管块升级时自动清理） |
| 建议 | `data/usage/` | 今日/历史耗费账本 |
| 可选 | `install-backups/` | NSIS 升级前自动备份的旧安装 DIY/新增核心文件与 `backup-report.json`；不属于运行数据，确认新版稳定后可整体删除，迁移机器时一般无需带走 |
| 敏感单独处理 | `data/credentials.env` | 明文 Key；如需迁移请安全传输并在新机重新收紧 ACL（网关启动会自动收紧 data，但该文件 ACL 仅靠启动 `restrictDataDirAcl` 重置继承 + 保存时 icacls） |
| 可不带 | `data/webview2/`、`data/upstream-tmp/`、`data/token`、`data/desktop-icon.ico`、`data/*.log` | 可重建/自动生成；`token` 自动生成新值即可 |

迁移到新机器/新路径：

1. 停止应用，复制上表文件到新根目录的 `data/` 与 `config.json`。
2. 新机无需 `~/.dsh` 模板：`prepareDshHome` 会用配置的智序入口 `--profile acp --dump-config` 重建 `data/dsh-home/profiles/acp`（只接受含 `@zhixu/harness-acp` 的智序 profile）。
3. 修改 `config.json` 的 `dsh.bin/version` 指向智序（或设 `DSH_BIN`/`DSH_VERSION`）；使用完整发布包时确认 `runtime/node/node.exe` 随包，源码运行则确认 `node` 在 PATH。
4. 启动后看 `data` ACL 是否自动收紧、`/health` 是否正常；打开老会话确认可加载与恢复；首次使用检查设置里的 Key 是否仍在（若未带 `credentials.env` 则到设置里重新填）。

### 3.1 自动备份脚本与每周计划任务（2026-12-24 落地）

- 脚本：[`scripts/backup-user-data.ps1`](../scripts/backup-user-data.ps1)（兼容 Windows PowerShell 5.1；zip 与 SHA256 全部用 .NET API，不依赖 `Get-FileHash`/`Expand-Archive` 模块状态）。
- 手动执行：

```powershell
# 标准安装布局（默认 %LOCALAPPDATA%\zhixu-ling → %LOCALAPPDATA%\zhixu-ling-backups，保留 8 份）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-user-data.ps1
# 本机自定义布局（T 盘数据根 + E 盘产物盘，须显式传参）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-user-data.ps1 `
  -UserRoot '<安装根>\user' -BackupDir '<交付目录>\zhixu-ling-backups' -Keep 8
```

- 产出 `zhixu-ling-user-backup-<yyyyMMdd-HHmmss>.zip` 与同名 `.sha256.txt`（格式 `HASH  文件名`，大写 hex）；zip 内统一顶层目录 `zhixu-ling-user/`，并追加 `backup-manifest.json`（时间、主机、userRoot、entries、sourceBytes、排除规则、`skipped[]`）。同时间戳 zip 已存在时拒绝覆盖；`-Keep N` 按 LastWriteTime 保留最新 N 份并删除其 sidecar（`0` = 不轮转，默认 8）。
- 默认排除可再生缓存/日志：`data\webview2\`、`data\upstream-tmp\` 与所有 `*.log`；`-IncludeCaches` 可打完整冷备。其余全部打包：`data\sessions*\`（含 `sessions-archive-*` 归档目录）、`data\dsh-home\`、`data\usage\`、`exports\`、根目录 `config.json*`、`data\credentials.env`、`data\token`、`github-recovery-codes.txt` 等。单文件读取失败只记入 manifest 的 `skipped`，不中断整份备份；条目为 0 时删除空包并报错。`-BackupDir` 位于 `-UserRoot` 之内会被拒绝（防止把历史备份递归打进新包）。
- **安全**：备份含明文 Key、token、GitHub 恢复码，只能留在本机可信磁盘，**禁止放入 Obsidian 库、同步盘或公开仓库**。
- 计划任务：`ZhixuLing-UserBackup-Weekly`（每周日 12:30；当前用户 Interactive 令牌、Limited 权限；`StartWhenAvailable` 补跑；执行超时 30 分钟），动作显式传本机 T/E 路径与 `-Keep 8`。查看结果：`Get-ScheduledTaskInfo ZhixuLing-UserBackup-Weekly`（`LastTaskResult = 0` 即成功）；手动触发：`Start-ScheduledTask ZhixuLing-UserBackup-Weekly`。需要重建时：

```powershell
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<仓库根>\scripts\backup-user-data.ps1" -UserRoot "<安装根>\user" -BackupDir "<交付目录>\zhixu-ling-backups" -Keep 8'
$t = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 12:30PM
$p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
Register-ScheduledTask -TaskName 'ZhixuLing-UserBackup-Weekly' -Action $a -Trigger $t -Principal $p -Settings $s -Force
```

- 运行中备份：脚本允许智灵运行时执行（事件流按行追加，个别独占文件进 `skipped`）；但物理一致的完整冷备（尤其 `dsh-home` 内 zstd 会话库）仍建议先退出智灵再跑，或依赖周日 12:30 通常无活跃轮次。
- **还原步骤**：① 退出智灵；② 复制 zip 到临时目录，用 `tar -xf <zip> -C <临时目录>`（Windows 10+ 自带 bsdtar）或资源管理器解压；③ 用 `Get-FileHash <zip>` 与 `.sha256.txt` 比对；④ 先把现有用户根整体改名留底，再把解压出的 `zhixu-ling-user\` **里面的内容**复制回用户根（本机 `<安装根>\user\`；注意不要多嵌套一层 `zhixu-ling-user`）；⑤ 启动智灵，核对会话列表/历史、设置中的 Key 与 `/health`。
- 已验证（2026-12-24，本机）：首份真实备份 218 项、源 13.02 MB（排除缓存/日志后）、zip 8.19 MB、`skipped=0`；还原到临时目录后 29 个会话目录齐全，58 个 `events.jsonl`/`meta.json` 与源文件逐一 SHA256 一致，`config.json`、`data\credentials.env`、`data\token`、`github-recovery-codes.txt` 哈希一致；计划任务注册后实跑 `LastTaskResult=0` 并产出新 zip。

## 4. 故障排查

### 4.1 日志与观测点

| 位置 | 看什么 |
|---|---|
| `data/desktop-shell.log` | 壳启动/窗口事件、`page load: Started/Finished`、`window chrome theme applied`、`desktop icon synced`、panic、`gateway exited early` 与网关尾部日志 |
| `data/desktop-gateway.log` | 网关监听地址、智序上游、token 文件位置提示（不含明文 token）、Node 异常 |
| `http://127.0.0.1:8787/health` | `{ok,sessions,theme,dataAcl}`；壳靠它探活和同步主题；`dataAcl` 为 `partial`（部分子项重置失败）或 `failed` 时说明启动时收紧 `data/` ACL 未完全成功（页面加载会 toast 提示，可 `icacls data /T` 核查残留条目） |
| `data/sessions/<id>/events.jsonl` | 完整转录：`note`/`error`/`turn_end`/`tool_call`/`telemetry` 都在这里 |
| `data/sessions/<id>/raw.jsonl` | 默认**不生成**；调试时把 `config.json` 的 `rawLog` 设为 `full` 或 `errors`（或用 `ZHIXU_LING_RAW_LOG=full`）并重启网关，排查完改回 `off` 并清理旧 raw |
| `data/dsh-home/sessions/<workspace>/<id>/` | 智序持久会话数据（格式由智序维护；智灵不读不写，注意可能含明文 prompt） |
| `data/usage/<YYYY-MM-DD>.jsonl` | 当日每次模型调用账本（与右侧“今日耗费”对应） |
| Windows 事件/进程 | `Get-CimInstance Win32_Process` 看 `zhixu-ling.exe`、`node src/main.ts`、`dsh ... --profile acp` 是否存活 |

### 4.2 常见现象与处理

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 打开应用闪退/立即退出 | 网关未在 25 秒内就绪；端口被占；包内 Node 与 PATH Node 均不可用/版本过低；上游版本校验不匹配或 `dsh.bin` 未指向智序；数据目录权限 | 看 `data/desktop-shell.log` 里 `gateway exited early`/“网关未能在限定时间内就绪”与 `desktop-gateway.log` 尾部；完整包确认 `runtime/node/node.exe` 存在（或设 `ZHIXU_LING_NODE`），源码运行确认 `node -v`；检查端口 `8787`；核对 `dsh.version` 与实际 `package.json`；确认以正常权限启动 |
| 页面白屏/空白 | WebView2 数据目录/权限/低完整性；网关未监听 | 看 `page load` 日志是否 Finished；检查 `data/webview2` 权限；必要时短暂移走 `data/webview2` 让其重建；确认 `/health` |
| `upstream_start_failed` / 版本不匹配 / 提示「没有声明智序扩展协议」 | `dsh.bin` 未配置、路径错误、指向的不是智序，或版本与 `dsh.version` 不符 | 按 §2 校准 `dsh.bin/version` 指向智序；临时可用 `DSH_BIN`/`DSH_VERSION` |
| 会话出现 `resume_failed` + `cold_start` | 上游会话日志丢失/损坏/cwd 不匹配 | 正常兜底：壳已新开上游会话并在下一问注入摘要；原 transcript 仍在 `events.jsonl`。若频繁出现，核对会话 workspace 是否被移动、`data/dsh-home` 是否被清 |
| 出现 `user_patch_failed` | `data/user.patch.yml` 不是合法上游 `--patch` 清单/内容报错 | 上游已自动去掉用户 patch 重试并继续可用；按 note/日志里的错误修正或删除 `data/user.patch.yml` 后重启网关 |
| 设置里「检查更新」失败/提示未配置更新源 | 未设置 `updates.url`（默认，不发请求）；`enabled=false`；网络/证书/超时；更新清单不是合法 JSON 或缺少有效 `version`；发生重定向（`redirect: 'error'`） | 需要更新检查时在 `config.json` 配置 `"updates": { "enabled": true, "url": "https://<发布域>/update.json", "releasePage": "https://github.com/<org>/<repo>/releases" }` 后重启；url/releasePage 必须为 HTTPS。检查器只提示、不下载/安装；发布页仅允许 `github.com`、高德域名或与本机 `updates.releasePage` 完全一致的 URL（远端 update.json 返回的发布页不享受精确例外） |
| NSIS 升级在备份步骤中止 | 旧 `install-manifest.json` 存在但备份脚本无法读取/哈希/复制；文件被占用；用户数据目录不可写；清单路径异常 | 看安装详情中的 `[backup]`/错误信息；关闭正在运行的智灵与占用源码的编辑器，确认 `<userRoot>` 可写后点「重试」；也可取消安装，手动复制安装目录后再升级。不要为了绕过备份直接删清单，除非已自行备份 |
| 点击「在高德地图中打开」无反应/报 `open_external_failed` | WebView 直接 `target=_blank` 不可用（已改为 `ui.openExternal` 走系统浏览器）；或链接不在白名单/https 校验失败 | 确认前端已更新到走 `ui.openExternal`；仅允许 https 的高德域名（`uri.amap.com`/`*.amap.com`/`ditu.amap.com`）；失败 toast 会显示原因 |
| 位置搜索报 `amap_key_missing` / 地图不显示 | 未配置 `AMAP_WEB_KEY`、Key 无效/超配额/网络问题，或安装版 `dotenvPath` 没指向 `.env` | 在 `.env` 或 `data/credentials.env` 设置 `AMAP_WEB_KEY`（高德「Web服务」Key）；安装版可在 `config.json` 设 `dotenvPath`（自用可指向本机私有 `.env`，不要提交该路径或 Key）；`/map/static` 失败会返回 502 文本，日志不含 Key |
| 左侧没有「位置」标签 / 位置与地图请求报 `location_disabled` | `config.json` 的 `location` 未开启（默认 `false`，发布版默认关闭） | 在 `%LOCALAPPDATA%\zhixu-ling\config.json` 设 `"location": true` 后重启应用；自用安装版已显式开启 |
| 位置页系统定位失败（`location_unavailable` / `location_timeout` / `unsupported`） | Windows 位置服务被关、位置权限未放行、`lfsvc` 未运行、无 Wi‑Fi/网络定位可用，或超过 20 秒 | 确认 `Get-Service lfsvc` 为 Running；`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\location` 与 `...\location\NonPackaged` 的 `Value` 为 `Allow`（或 Windows 设置 → 隐私和安全性 → 位置 允许桌面应用访问位置）；本机已验证系统层面放行；仍失败可在位置页搜索地点手动设置。本机无 GNSS 模块，返回的是 Wi‑Fi/网络融合定位（精度约 118 m），不是北斗卫星直测 |
| 启动报 `配置加载失败（...config.json）` | `config.json` 非法 JSON 或字段类型/范围不合法 | 按错误提示修正 `config.json`（可参考 `config.example.json`）；程序不会自动改写配置 |
| 启动报 `价格配置无效` / `无法读取价格配置` | `pricing.json`（或 `pricingPath` 指向的文件）缺失、非法 JSON、字段错误或缺失生效日期 | 按错误提示修正价格表（参考仓库 `pricing.json`）；确保安装目录/发布包包含 `pricing.json`（`sync-installed.ps1` 会自动同步；程序根 `pricing.json` 属官方核心文件，已入 `install-manifest.json`，本地修改会显示 `installIntegrity=modified` 并在同步时备份为 `pricing.json.bak-<时间>`；用户自定义价格表请放用户目录并用 `pricingPath` 指向） |
| 状态栏缓存/速度一直为“-” | 智序未上报 `_zhixu/session_event`（协议变化或事件形状改变） | 会话仍可用；按 §2 核对智序版本并重跑 `npm run smoke:paths`，必要时更新 `src/zhixu-ext.ts` |
| 右侧缓存/速度/今日耗费显示 `-` | 尚无模型调用完成、样本过短（生成区间 <50ms）、或 telemetry 报错 | 发一条消息后观察；过短回复不显示速度属正常；看 events 里 telemetry 事件与 note |
| 余额/今日耗费/本次对话耗费不对 | 余额 Key 来源/端点；价格表过期；节假日未算峰谷；缓存写入按未命中；本次对话按会话 transcript 汇总 | 看 `billing.balances`/设置里的 Key 来源与 Base URL；核对 `src/usage.ts` 价格核验日期与 `pricing.json` 是否覆盖最新官方价格（见 [已知限制.md](已知限制.md) #8）；本次对话看该会话 `events.jsonl` 的 telemetry 事件 |
| 审批全部自动拒绝/超时 | 无已认证窗口；超过 `approvalTimeoutMs`（60s）；上游提前退出 | 保持窗口在前台并处理审批；超时按设计拒绝（fail-closed）；或改大 `approvalTimeoutMs` 重启网关 |
| 工具命令全部失败、报 `Win32 5: grantWrite(...)` | 上游沙箱要对工作区/临时目录写 capability ACE/低完整性标签，需要当前用户对二者有 `WRITE_OWNER/WRITE_DAC`（完全控制） | 给会话工作区与 `data/upstream-tmp` 当前用户完全控制（`icacls <dir> /grant:r "<user>:(OI)(CI)(F)"`）；确保未把 `data` ACL 改成无用户完全控制 |
| 令牌轮换后仍能进旧窗口/旧 token 复活 | `config.json` 写了 `token` 或设了 `ZHIXU_LING_TOKEN`，它们优先于 `data/token` | 去掉固定值后重启再轮换（[已知限制.md](已知限制.md) #5） |
| 重启后审批显示未知工具 | 旧网关 bug 已修（hydrate 重建 toolCalls）；若仍出现，`events.jsonl` 里可能原本缺 `tool_call` | 看该审批前是否有 `tool_call` 事件；approval_request 早于 tool_call 时按 fail-closed 显示未知并建议拒绝 |
| 提示上游版本校验失败但路径存在 | 智序入口同级 `package.json` 版本与 `dsh.version` 不一致 | 确认智序仓库所在版本；校准 `dsh.version` 后重启 |
| 无法拖入图片 / 粘贴图片无反应 | 当前前端支持剪贴板粘贴 `png/jpeg/webp/gif`（≤10MB、最多 8 张）并经 `session.prompt.images` 发送，但没有拖拽处理器；若上游/模型声明不支持图片，会返回本地化拒绝 | 拖拽尚不可用；粘贴问题先查附件区、`prompt-images.ts` 校验与上游模型能力 |

### 4.3 排查 raw 时注意

- `raw.jsonl` 含明文 prompt 与工具输出；只在需要复现线缆问题时临时开启 `rawLog: "full"`（或 `errors` 看诊断），排查完改回 `off` 并删除生成的文件。
- `data/` 当前只有当前用户/SYSTEM/Administrators 可访问（`icacls data` 可验证）；请勿把 `data` 或凭据复制到公开位置。

## 5. 配置与验证速查

- 配置项、目录文件、协议、事件与 note 语义见 [MAP.md](MAP.md) §4/§5/§11。常用：
  - 权限级别：`config.json` 的 `permissionMode`（`read-only | workspace-write | danger-full-access`），或 `DSH_PERMISSION_MODE`；“设置”弹窗修改会写回 config 并回收空闲上游。
  - 位置与地图：`location`（`true | false`，默认 `false`；发布版默认关闭，自用安装版设为 `true`）。
  - 位置上下文提示词：`locationContext`（`true | false`，默认 `false`；与 `location` 解耦，开启才把精简的 `[位置上下文]` 写入身份 overlay；自用安装版设为 `true`）。
  - 自判开关：`selfJudge`（`true | false`，默认 `false`；关闭时不注入任何提示；开启后把内部判定提示写进 `host-prompt.json` 的 `host.persona.self-judge` 槽，可用 `data/self-judge.md` 覆盖；也可通过设置页 `judge.get` / `judge.set` 切换，运行中会话会被拒绝、空闲上游回收后生效）。
  - 计费价格表：`pricingPath`（默认程序根 `pricing.json`，官方核心文件、入安装清单；用户自定义放用户目录如 `data/pricing.json` 并指向它）；模型条目按 `effectiveFrom` 生效日期，峰谷含 `weekdays`/`windows`/`holidays`/`extraWorkdays`；官方改价追加条目并更新 `note`。
  - 更新检查：`updates.enabled`（默认 true）/ `updates.url`（默认空，零请求）/ `updates.releasePage`；仅 HTTPS，手动检查，不自动下载。
  - 原始日志：`rawLog`（`off | errors | full`），`ZHIXU_LING_RAW_LOG` 优先。
  - 审批超时：`approvalTimeoutMs`（默认 60000）。
  - 空闲回收：`idleTimeoutMs`（默认 600000，0 表示关闭，测试常用小值）。
- 改动后的验证清单：
  1. `npm run typecheck`
  2. `npm test`（全量必须全过；当前权威用例数以 `docs/MAP.md` §14 最近一次实测与 CI 输出为准，不要在操作手册里维护易过期的硬编码数字；覆盖前端 jsdom 交互冒烟、启动配置页、API Key 更换/清除流程、自判开关、位置上下文开关、同步/升级备份与卸载护栏实测；不触真实 API）；CI 同款检查见 `.github/workflows/ci.yml`。**必须用 Node 24 跑**（见 §6.5）
  3. 改前端：提取内联脚本做 `node --check`，重启应用看 `page load: Finished` 与页面功能
  4. 改智序接入/权限/ACL：跑 `npm run smoke:paths`（真实消耗 token）与 `test/zhixu-ext.test.ts`、`test/gateway.test.ts`
  5. 改 Rust 壳：`cargo build --release`；必要时 `ZHIXU_LING_DESKTOP_SMOKE=1` 做桌面冒烟
  6. 同步更新 `CHANGELOG.md` 与受影响文档，在 `zhixu-ling` 仓库本地提交（确认暂存区无 `data/`、`.env`、真实密钥）；**推送远端需先确认**。

## 6. 版本通道与发版检查清单

### 6.0 单仓全量公开（2026-12-26 起，取代此前的内测版 / 公开版双仓口径）

- **仓库即完整源码**：`main` 就是公开仓库 `zhiqiluo15/zhixu-ling`，不再有内测 / 公开裁剪之分；`src/features/`、`web/features/`、`test/features/` 是仓库的正式组成部分；`release/public/` 覆盖层与 `scripts/build-public.mjs` 已移除。§6.1–§6.4 的「自用内测线 / 对外正式版」双通道口径只适用于 2026-12-22 之前的历史发版。
- **版本号规则**：
  - 唯一源头是 `package.json`；开发期带预发布后缀（`X.Y.Z-dev.N`），定版时去掉后缀并打 `vX.Y.Z` 标签。
  - 已发布的号冻结：发出后再改必须进新号（补丁 `X.Y.(Z+1)`，新功能 `X.(Y+1).0`），不回改已发布快照。
  - 更新以增量、非破坏为原则：新增配置键必须带默认值；删除配置键或改变既有键语义要进主版本号。
- **发版步骤**：
  1. 定版提交：同步更新 `package.json` 版本、`CHANGELOG.md` 与受影响文档；`npm run typecheck` 与 `npm test` 全过。
  2. 组装发布目录（扁平 stage，不含目录链接）：智灵运行文件 + 从 `vendor/` 解压的 runtime + 预构建 `zhixu-ling.exe`；重建 `install-manifest.json`。`build-installer.mjs` 会拒绝含 `config.json`、`.env`、`credentials.env`、`token`、`data`、`.zhixu-ling-install.json` 的 stage，也会拒绝已含目录链接的 runtime。
  3. NSIS 打包：`node scripts/build-installer.mjs --stage <发布目录> --out <setup.exe>`。
  4. 隔离目录验收：安装标记版本、`/health` 的 `installIntegrity=ok`、桌面冒烟（`ZHIXU_LING_DESKTOP_SMOKE=1`）、默认卸载保留数据。
  5. 推送 `main`（含同步更新的仓库根 `updates.json`）、打 `vX.Y.Z` 标签、建 **Latest** Release 并上传 4 个资产：`zhixu-ling-v<版本>-setup.exe`、同名 `.sha256.txt`（`HASH  文件名`，大写 hex、两空格）、`zhixu-ling-v<版本>-RELEASE-NOTES.md`、`updates.json`（资产名必须正好 `updates.json`，供人工下载与第三方镜像）。
- **红线**：不带 `data/`、`.env`、真实密钥与会话日志；不带模型权重、地图服务 Key 与厂商 Key；`vendor/` 里的 runtime 压缩包必须与 `zhixu/` 源码对应并附带 sha256；`assemble-stage.mjs` 校验 `zhixu/runtime.json` 的 `commit` 与制品文件名 `zhixu-runtime-<commit>.tar.gz`、`scripts/setup.mjs` 的 `RUNTIME_COMMIT` 三者一致（不一致拒绝组装）；发版前必须从 `zhixu-harness` 当前 HEAD 重建 runtime 并替换 vendor 制品。
- **更新源**：应用读仓库默认分支的 `updates.json`（`https://raw.githubusercontent.com/zhiqiluo15/zhixu-ling/main/updates.json`）。`src/update-check.ts` 用 `redirect: 'error'` 不跟随重定向，因此**不能**指向 `releases/latest/download/updates.json`（GitHub 会 302）。定版时必须同步更新仓库根 `updates.json` 的 `version` 与 `releasePage`，否则已安装用户检查不到新版本。
- 推送远端、改仓库可见性、建 Release 都属对外操作，须先确认。

### 6.1 两个通道

| 通道 | 版本线 | 定位 | 分发形态 |
|---|---|---|---|
| 自用（安装版） | `v1.2.1` 已发布（2026-12-31，tag `v1.2.1` → `a5debc0`；上一版 `v1.2.0` → `26f907a`，CI 52855720872）；日常增量继续用 `-WebOnly` / `-GatewayOnly` 同步 | 自己先日常用（dogfooding），挡住大部分问题 | NSIS 安装器、本机安装脚本；完整包含 Node 与智序运行时；未签名 |
| 对外正式 | 最新 Release 为 `v1.2.1`（2026-12-31 发布；此前 `v1.2.0`、`v1.1.0`，公开基线 `v1.0.0`） | 从通过验收的同一提交/标签构建发布 | GitHub Release 四资产：NSIS 安装器、SHA-256、RELEASE-NOTES、`updates.json`；第三方许可文本随依赖目录保留并汇总于 `docs/第三方许可汇总.md`；待代码签名 |

- **单仓全量公开（§6.0）**：自用与对外是同一份源码、同一棵树，不做“自用分支 / 公开分支”两套代码，也没有内测专属裁剪流程；差异只在打包与签名层。自用想加的功能直接进 `main`，不要留在自用包里形成私有补丁。
- **开发期不每次打包**：日常改代码只需 `typecheck` / `test` 并用仓库验证；想让本机安装版跟上时按 §1.2 选择 `sync-installed.ps1 -WebOnly`（仅前端热刷新）、`-GatewayOnly -WaitForIdle`（网关/脚本/文档原地重启）或含 Rust 变更的完整 `-Restart`。本机必须显式传 `-InstallDir T:\zhixu-ling\app -UserRoot T:\zhixu-ling\user`；脚本不动 `runtime`/`node_modules`、不生成安装包，同步后重建 `install-manifest.json`（`pricing.json` 若被本地改过会先单独备份）。完整 NSIS 打包只在里程碑/定版时做（§6.2）。
- **版本与证据**：源码版本见 `package.json`，对外发布见 `updates.json` 与对应 Release；首个公开基线为 v1.0.0。旧树同号记录按日期和提交区分。v1.2.0（`26f907a`）完成语音闭环，但内置运行时仍是 `271487bb`；v1.2.1（`a5debc0`）更换为 `df10282d`。沿用旧版的测试结果不可标作新包实测。x 主版本须另行决定，y 大版本用于兼容里程碑，z 小版本按修复批次发布；日常文档和检查改动留在 Unreleased。
- 自用数据与对外验收数据隔离：不要同一份 `data/` 同时跑两个版本（上游会话日志会被两个进程写入）；对外验收用全新的 `ZHIXU_LING_ROOT` 或干净账户。
- 自用数据（`config.json`/`data/`/`credentials.env`/私密会话）绝不进对外包；对外包从仓库重新构建、不带 `data/`。

### 6.2 自用内测发版清单（里程碑/定版时执行）

日常小步开发用 §6.1 的 `scripts/sync-installed.ps1` 增量同步即可；以下清单在攒到一批改动、想固定一个自用版本或准备对外提升时执行。

1. `npm.cmd run typecheck`、`npm.cmd test` 全过（不触真实 API）。
2. 行为变更已登记 `CHANGELOG.md`；README / `docs/` 同步；文档链接有效、最后核对日期已更新。
3. 版本号统一：运行 `node scripts/set-version.mjs <版本>`（同步 `package.json`、`package-lock.json`、`desktop/src-tauri/Cargo.toml`、`Cargo.lock`、`tauri.conf.json` 共 5 个文件并回读校验；`--check` 只校验，不一致时退出码 1）。`src/server.ts` / `src/acp-client.ts` 已通过 `resolveAppVersion()` 读 `package.json`，不再硬编码；`installer/zhixu-ling.nsi` 的默认版本由 `build-installer.mjs` 的 `/DAPP_VERSION` 覆盖；`updates.json`（version/releasePage/releaseNotes）与 `CHANGELOG.md` 的新版本段落由第 10 步的 `scripts/release.mjs` 自动生成。
4. `git status` 确认暂存区无 `data/`、`config.json`、`credentials.env`、`.env`、真实密钥；本地提交（标签由第 10 步的 `scripts/release.mjs` 创建，推送远端需先确认）。
5. 构建并重新组装发布目录到 `<发布输出目录>\智序之灵-v<版本>-<通道>-REV-<字母>`（自用版/正式版）：运行 `node scripts/assemble-stage.mjs --out "<发布目录>"`（一条命令完成复制、runtime 解压、门禁校验与 `install-manifest.json` 生成；目标目录非空需加 `--force`）。Node 发行包自动发现，顺序为 `--node` → `ZHIXU_LING_NODE_DIST` → 已安装实例（`ZHIXU_LING_INSTALL_DIR` 或注册表 `HKCU\Software\ZhixuLing` 的 `InstallDir` 下的 `runtime\node`）→ `vendor` 下以 `node-v` 开头的目录；都找不到才需要显式 `--node`。脚本组装的内容为：`zhixu-ling.exe`（`npm.cmd run desktop:build` 产物）、`src/`、`web/`、`docs/`、`scripts/`、`desktop/src-tauri/icons/`、生产依赖 `node_modules`（`scripts/prod-deps.mjs` 从 package-lock 计算直接+传递生产依赖：`ws`、`sherpa-onnx-node` + Windows 平台包、`msedge-tts` 及其传递依赖）、`runtime/node/`（**不在仓库内**：铺入官方 Node v24.22.3 win-x64 发行包的 `node.exe` 与 `LICENSE` 等许可文件，可从已发布包或官方 zip 取；`post-install.ps1` 与桌面壳都按 `<安装根>\runtime\node\node.exe` 找 Node）、`zhixu/`（从 `vendor/zhixu-runtime-<commit>.tar.gz` 解压的**扁平**内置智序运行时，含 `runtime.json`/`junctions.json`/`ensure-links.mjs`/`node_modules/@zhixu/harness` 与随包许可文件；**不能带目录 junction**，否则 NSIS 跟随链接会造成重复/环，`build-installer.mjs` 会直接拒绝）、`pricing.json`、`config.example.json`、`package.json`/`package-lock.json`、README/CHANGELOG/LICENSE/NOTICE/PRIVACY。**`安装-智序之灵.cmd`/`卸载-智序之灵.cmd`/`install.ps1`/`uninstall.ps1`/`使用说明.txt` 不进 stage**，由 NSIS 从 `SOURCE_ROOT` 注入（`installer/使用说明.txt`、`installer/*.cmd`、`scripts/install-local.ps1` → `install.ps1`、`scripts/uninstall-local.ps1` → `uninstall.ps1`），因此仓库已备齐这些文件、组装时不用再手工放。`.ps1`、`.nsi` 与中文说明保持 UTF-8 BOM；`.cmd` 内容纯 ASCII；包内无 `config.json`/`data`/凭据/安装标记。`install-manifest.json` 由 `assemble-stage.mjs` 生成（`sync-installed.ps1` 同步安装目录时也会自动重建）。
6. 构建 NSIS 安装器（NSIS 3.x；本机工具在 `<工具目录>\nsis-3.13\makensis.exe`）：
   ```powershell
   node scripts/build-installer.mjs --stage '<发布输出目录>\<发布目录>' `
     --out '<发布输出目录>\智序之灵-v<版本>-<通道>-REV-<字母>-setup.exe' `
     --makensis '<NSIS目录>\makensis.exe'
   ```
   默认 LZMA solid 压缩；`--fast`（不压缩）只用于快速验证安装流程。安装器版本取 `package.json`，`/D=` 必须是命令行最后一个参数且不加引号。生成后用 .NET SHA256 写同名 `.sha256.txt`。耗时基线与提速做法见 §6.5。
7. 本机安装验证：优先运行 NSIS setup（可 `/S /D=<隔离目录> /NOSHORTCUTS /NOREGISTRY` 做自动验收），再验证正式快捷方式安装；确认 exe/包内 Node、`/health` 的版本与 `installIntegrity=ok`、设置页更新检查、`desktop-smoke PASS`。升级路径还要验证 DIY 文件进入 `install-backups/`、用户数据保留；卸载验证默认保留与 `/PURGEDATA`。
8. 打归档压缩包优先用 **zstd**（Windows 11 自带 bsdtar 支持 libzstd；历史基线约 5 秒/179 MB，曾因目标盘 I/O 异常明显变慢，先测磁盘负载，必要时在快盘压缩后再移动）：`tar.exe -a -c -f '<发布输出目录>\<包名>.tar.zst' -C '<发布输出目录>' '<包名>'`；需要 zip 兼容时再打 `.zip`（小文件多、耗时约数分钟）。生成对应 SHA-256；内部包优先 `.tar.zst`，对外 v1 以 NSIS setup 为主。
9. 升级前先停应用并备份用户数据（§3）。
10. 生成发布元数据并打标签：运行 `node scripts/release.mjs --version <版本> --setup '<setup.exe>'`——校验版本号一致与工作树干净，从上一标签到 HEAD 的提交自动生成 `CHANGELOG.md` 新段落与 `updates.json`（version/releasePage/releaseNotes），提交为 `chore(release): v<版本>` 并创建本地附注标签；`--dry-run` 只预览不落盘。**默认不推送、不建 Release**；对外发布需显式加 `--publish`（推送 main + 标签并用 `gh release create` 上传资产），属对外操作，按约定先确认。

### 6.3 对外正式版提升清单（在 6.2 基础上）

1. 从已通过自用内测的**同一提交/标签**出发，不夹带未内测的新功能；有问题回 `main` 修完重走流程。
2. 打包层：NSIS 安装器、随包 Node、SHA-256 已具备；第三方许可已汇总（见 `docs/第三方许可汇总.md`，依赖版本变动时需重新核对；含 MPL-2.0/LGPL-3.0-or-later 与缺独立许可文件包的注意事项）；仍需代码签名（或明确声明未签名及 SmartScreen 处理）、公开 Release 与正式 `updates.url`/`releasePage`。
3. 干净环境验收：**仅主版本更新（x+1，如 v2.0.0）** 跑干净真机/干净 Win11 VM（skill `zhixu-vm-acceptance`，2026-12-31 用户规则）；y 大版本 / z 小版本改为本机隔离目录 NSIS 静默安装 + 桌面冒烟 + `/health` `installIntegrity=ok` + 卸载保留用户数据 + 全量测试作为验收证据，不再开 VM。
4. 验收使用干净临时 `ZHIXU_LING_ROOT`，不带自用 `config.json`/`data`/Key。
5. 核对对外内容：无密钥、无私密会话或真实上游日志、无自用路径；LICENSE 与随包组件第三方声明齐全；发布说明含已知限制与校验值。
6. 打 `v1.x` 标签并发布（对外发布/推送属对外操作，需先确认）。

### 6.4 正式版纳入判据（2026-12-20 明确）

**纳入判据**（按顺序判断）：

1. **共通能力**（所有用户都适用、无自用专属依赖/密钥/路径、有测试且不降低默认安全档位）→ 进正式版、默认开启。
2. **可选或高风险特性**（实验性提示词、位置/地图、高阶权限）→ 代码可进正式版，但必须由 `config.json` 控制且**默认关闭**；正式发布说明写清边界与风险，自用安装版可自行开启。
3. **未验证的拦截/实验层** → 不得进默认行为；观察层可以进，但必须明确声明不参与审批/拦截。
4. **自用个人配置、数据与密钥** → 永不进包（`config.json`、`data/`、`credentials.env`、`.env`、会话、私密路径、本机绝对路径）。
5. **已移除/放弃的试验**（如 Scope Card）不随正式版发布；定版从通过验收的同一提交去掉 `-dev.N` 后缀，不夹带未验收的新功能。

**下表原为 1.1.0 候选范围，其内容已全部并入 `v1.0.0` 基线**（仅作历史记录保留；v1.0.0 之后不再维护该候选清单）：

| 改动 | 进 1.1.0 | 默认/边界 |
|---|---|---|
| 凭据优先级（本机保存优先于 env）、清除回退、启动配置页、换 Key 专用页、`/anthropic` 端点修正、界面不显示 Base URL | 进 | 默认行为，所有用户适用 |
| 设置弹窗分组与高级选项折叠、说明文案改为不显性（`?` 悬浮） | 进 | 默认行为 |
| 内置身份精简、`[位置上下文]` 合并为独立开关 `locationContext` | 进 | `locationContext` 默认 `false`；`location` 默认 `false`（自用开启） |
| 自判开关 `selfJudge` | 进代码 | **默认 `false`**，仅用户手动开启；不保证效果、不绕过上游审核（已知限制 #12） |
| 影子工具策略只读观察 + 审批卡静态风险提示 | 进（观察层） | 不改变审批结果与执行；只写本地统计；规则为草稿（已知限制 #11） |
| 受控授权 Scope Card / 审批规则表 | 不进 | 已移除，正式版不含相关代码与界面 |
| 版本号通道规则 `1.1.0-dev.1` | 已并入 v1.0.0 | 该通道规则已作废；`config.example.json` 的 `releasePage` 指向 v1.0.0 Release |
| 自用配置/数据（`danger-full-access`、`location`/`locationContext: true`、`dotenvPath` 指向本机 `.env`、`AMAP_WEB_KEY`、凭据、会话、本机路径） | 不进包 | 正式版由 `config.example.json` 重新生成默认配置，验收用干净 `ZHIXU_LING_ROOT` |

定版前核对：`config.example.json` 保持 `permissionMode: "workspace-write"`、`rawLog: "off"`、`location: false`、`locationContext: false`、`selfJudge: false`，且不含自用路径/密钥。

### 6.5 验证与打包提速基线（2026-12-22 实测）

**测试必须用 Node 24。** `package.json` 的 engines 是 `^24.22.3 || >=26.13.1`；用更低的 Node（如本机 PATH 里的 22.x）跑 `npm test` 时 `test/config.test.ts` 会在 `loadConfig` 未知键用例处直接以 0xC0000409 崩溃，表现为「136 条里 1 条失败」，容易误判成代码回归。直接调用随包 Node：`& <安装目录>\runtime\node\node.exe --test <各测试文件>`；`npm test` 会跟随 PATH 里的 node，需先把 Node 24 放到 PATH 前面。

**耗时基线**（本机 24 核，1.2.0 发布目录 368.7 MB / 30,556 个文件；内置 `zhixu/` 扁平 28,479 文件 / 256.9 MB）：

| 环节 | 耗时 | 产物 |
|---|---|---|
| `npm run typecheck` | 约 1 s | — |
| 全量测试（Node 24，147 条） | 约 87 s | — |
| 其中 `test/gateway.test.ts` 单独 | 65–73 s | 44 条里十几条固定 4–8 s 的等待 |
| 其中 `test/web-ui.test.ts` 单独 | 约 36 s | — |
| 其余测试文件 | 1–2 s | 已跨文件并行 |
| 智序运行时构建（`build-runtime.mjs`） | 约 2.5 分钟（含 `build:lib:host` 75 s + deploy 70 s） | 扁平 256.9 MB / 28,479 文件 |
| NSIS LZMA solid（正式） | 公开版 169 s（57.8 MB）；正式版 225 s（57.8 MB） | 见安装包 |
| NSIS `--fast`（不压缩） | 约 20–30 s（1.1.0 实测，仅临时验证） | 见安装包 |

（NSIS 三行是直连 `Bin\makensis.exe` 的实测值；用根目录转发壳会慢一个数量级，见下方已知坑。）

**打包提速做法**
- **并行化定版流程（首选，零风险）**：版本号改好后先在后台单跑 LZMA 打包（单线程、占不满核），同时跑测试、写发布说明 / `updates.json` / SHA256；安装流程用 `--fast` 包先验一遍，正式包出来后再验真包。
- **zlib 只用于临时验证**：比 LZMA 快约 6 倍，但包体大 89 MB，不对外。NSIS 3.13 内置只有 zlib/bzip2/lzma，没有 zstd 与多线程 LZMA；内部归档继续用 `tar.exe -a -c -f <包>.tar.zst`。
- **载荷精简（后续优化）**：1.2.0 起载荷为智序运行时 `zhixu/`（扁平约 257 MB / 28,479 文件，1,651 个链接记录、70 个外部包副本；旧 `dsh-tools` 的 656 MB 已移除）。可继续评估裁剪与 acp profile 无关的包（旧候选：`libreoffice-kit-win32-x64`、inspector、documentpreview、`sharp-wasm32`、`sherpa-onnx-win-x64` 22.4 MB）。确认 acp profile 不依赖后再剔除，载荷与压缩时间可降约 25–30%，但可能影响 DSH 的文档类功能，须实测。

**已知坑**
- **必须直连 `Bin\makensis.exe`，不要用 NSIS 便携包根目录的 `makensis.exe`**：根目录那个只是转发壳，会再拉起 `Bin\makensis.exe`；打包数万文件时它慢到 15 分钟以上仍不出包（CPU 只有十几秒、日志停在「Processing script file」之后，看起来像卡死）。同一 stage 直连 `Bin\makensis.exe`：`--fast` 19.8 s；LZMA solid 实测公开版 169 s（57.8 MB）、正式版 225 s（57.8 MB）。`scripts/build-installer.mjs` 自 2026-12-22 起会在候选路径旁找到 `Bin\makensis.exe` 时自动改用它，日志会打印实际使用的路径。另：`/DOUT_FILE` 用 ASCII 临时路径打完再改名为中文名，中文输出路径实测会让 makensis 长时间低 CPU 停滞。
- **安装验收的启动目录**：桌面壳定位程序根的顺序是「`ZHIXU_LING_APP_ROOT` → exe 所在目录及其上级（含 `resources`）→ 当前工作目录 → 编译期开发路径」，安装版从源码仓库目录启动也不会误用仓库（2026-12-23 修复）。验收时仍建议 `Start-Process -WorkingDirectory <安装目录>` 或显式设 `ZHIXU_LING_APP_ROOT`。
- **智序运行时是扁平文件树 + 安装时重建 junction**：stage/安装包内 `zhixu/` 无链接（NSIS `File /r` 会解引用 junction 并沿环膨胀）；`junctions.json` 记录 1,651 个目录链接，安装后 `scripts/post-install.ps1` 调用 `zhixu/ensure-links.mjs`（cmd `mklink /J`）重建；外部工作区包复制在 `node_modules/.pnpm/__external_*/node_modules/<name>`。不要用 PS 5.1 `New-Item -ItemType Junction`（会写出 `\??\Global\...` 坏目标）。
- `test/gateway.test.ts` 偶发 flake：单跑两次里出现过一次 exit=1、重跑即过，定版前若遇到先重跑确认，不要直接当成回归。

