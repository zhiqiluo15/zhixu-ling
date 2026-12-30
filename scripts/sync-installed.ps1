# 开发期增量同步：把仓库当前运行文件同步到已安装的目录，免去完整打包。
# 不改版本号、不复制 dsh-tools/runtime/node/runtime-node_modules、不生成 zip/校验文件（D62 起额外镜像语音依赖 sherpa-onnx-node / sherpa-onnx-win-x64 到应用 node_modules）。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sync-installed.ps1 [-NoBuild] [-Restart] [-InstallDir <dir>]
param(
    [string]$InstallDir = '',
    [string]$UserRoot = '',
    [switch]$NoBuild,
    [switch]$Restart,
    [switch]$WebOnly,
    [switch]$GatewayOnly,
    [switch]$NoReload,
    [switch]$WaitForIdle,
    [int]$IdleTimeoutSec = 900,
    [int]$IdlePollIntervalMs = 2000
)

$ErrorActionPreference = 'Stop'
if (-not $InstallDir) {
    $InstallDir = if ($env:ZHIXU_LING_INSTALL_DIR) { $env:ZHIXU_LING_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\zhixu-ling' }
}
$repo = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $repo 'src\main.ts'))) {
    throw "未找到仓库根（$repo）；请在 zhixu-ling 仓库内运行本脚本。"
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'zhixu-ling.exe'))) {
    throw "未找到已安装的智序之灵（$InstallDir）；请先用发布包的 install.ps1 安装一次。"
}

if (-not $UserRoot) {
    $UserRoot = if ($env:ZHIXU_LING_ROOT) {
        $env:ZHIXU_LING_ROOT
    } elseif ($env:ZHIXU_LING_USER_ROOT) {
        $env:ZHIXU_LING_USER_ROOT
    } else {
        Join-Path $env:LOCALAPPDATA 'zhixu-ling'
    }
}

if ($GatewayOnly -and ($Restart -or $WebOnly)) {
    throw '-GatewayOnly 只重启 Node 网关并保留桌面窗口；不能与 -Restart 或 -WebOnly 同用。整应用重启用 -Restart，仅前端热刷新用 -WebOnly。'
}

if ($WaitForIdle) {
    if ($WebOnly) {
        throw '-WebOnly 已通过 ui.reload 的活动轮次保护避免打断任务；-WaitForIdle 用于完整同步的 -Restart 或网关原地重启的 -GatewayOnly。'
    }
    if (-not $Restart -and -not $GatewayOnly) {
        throw '-WaitForIdle 必须与 -Restart 或 -GatewayOnly 一起使用：重启前先轮询 update.preflight，等待活动轮次结束。'
    }
    if ($IdleTimeoutSec -lt 1 -or $IdleTimeoutSec -gt 3600) {
        throw '-IdleTimeoutSec 必须在 1 到 3600 秒之间。'
    }
    if ($IdlePollIntervalMs -lt 250 -or $IdlePollIntervalMs -gt 10000) {
        throw '-IdlePollIntervalMs 必须在 250 到 10000 毫秒之间。'
    }
}

if ($WebOnly) {
    if ($Restart) {
        throw '-WebOnly 只热同步 web/ 前端资源并广播页面重载，不重启网关；整树同步请去掉 -WebOnly 后使用 -Restart。'
    }
    $webSrc = Join-Path $repo 'web'
    $webDst = Join-Path $InstallDir 'web'
    if (-not (Test-Path -LiteralPath (Join-Path $webSrc 'index.html'))) {
        throw "未找到前端源目录：$webSrc"
    }
    if (-not (Test-Path -LiteralPath $webDst)) { New-Item -ItemType Directory -Force $webDst | Out-Null }
    & robocopy $webSrc $webDst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "同步 web/ 失败（robocopy 退出码 $LASTEXITCODE）" }

    $manifestScript = Join-Path $PSScriptRoot 'install-manifest.mjs'
    & node $manifestScript build $InstallDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "生成安装清单失败（退出码 $LASTEXITCODE）" }
    Write-Host "[web-only] 已热同步 web/ 到 $webDst 并重建 install-manifest.json；未停止网关。"

    if (-not $NoReload) {
        $reloadScript = Join-Path $PSScriptRoot 'reload-ui.mjs'
        try {
            & node $reloadScript --user-root $UserRoot
            if ($LASTEXITCODE -ne 0) { throw "reload-ui.mjs 退出码 $LASTEXITCODE" }
            Write-Host '[web-only] 已通知运行中的智灵窗口热刷新；若有活动轮次，网关会拒绝，文件仍已生效。'
        } catch {
            Write-Warning "[web-only] 文件已同步，但热刷新通知未完成：$($_.Exception.Message)。应用未运行时下次启动生效；运行中且有活动轮次时可等轮次结束后手动刷新。"
        }
    }
    exit 0
}

if ($GatewayOnly) {
    Write-Host '[gateway-only] 同步网关/前端/脚本/文档，并由桌面壳原地重启 Node 网关；桌面窗口保持打开。'

    if ($WaitForIdle -and -not $NoReload) {
        $preflightScript = Join-Path $PSScriptRoot 'update-preflight.mjs'
        & node $preflightScript --user-root $UserRoot --wait --wait-timeout-ms ($IdleTimeoutSec * 1000) --interval-ms $IdlePollIntervalMs
        $preflightExit = $LASTEXITCODE
        if ($preflightExit -eq 3) {
            throw '智灵仍有会话正在运行；已停止网关同步重启。请等待本轮结束后重试。'
        }
        if ($preflightExit -ne 0) {
            throw "重启前预检失败（update-preflight.mjs 退出码 $preflightExit）；已停止 GatewayOnly 同步。"
        }
    }

    . (Join-Path $PSScriptRoot 'lib\sha256.ps1')
    $pricingSrc = Join-Path $repo 'pricing.json'
    $pricingDst = Join-Path $InstallDir 'pricing.json'
    if ((Test-Path -LiteralPath $pricingSrc) -and (Test-Path -LiteralPath $pricingDst)) {
        $dstHash = Get-Sha256Hex $pricingDst
        $srcHash = Get-Sha256Hex $pricingSrc
        if ($dstHash -ne $srcHash) {
            $expected = $null
            $manifestPath = Join-Path $InstallDir 'install-manifest.json'
            if (Test-Path -LiteralPath $manifestPath) {
                try {
                    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($manifest.files -and $manifest.files.PSObject.Properties['pricing.json']) {
                        $expected = [string]$manifest.files.PSObject.Properties['pricing.json'].Value.sha256
                    }
                } catch {
                    $expected = $null
                }
            }
            $userModified = (-not $expected) -or ($dstHash -ne $expected.ToUpperInvariant())
            if ($userModified) {
                $stampOverride = $env:ZHIXU_LING_SYNC_BACKUP_STAMP
                $stamp = if ($stampOverride -and $stampOverride -match '^\d{17}$') { $stampOverride } else { Get-Date -Format 'yyyyMMddHHmmssfff' }
                $backup = Join-Path $InstallDir "pricing.json.bak-$stamp"
                $counter = 1
                while (Test-Path -LiteralPath $backup) {
                    $backup = Join-Path $InstallDir "pricing.json.bak-$stamp-$counter"
                    $counter++
                }
                Copy-Item -LiteralPath $pricingDst -Destination $backup -Force
                Write-Host "[gateway-only] 检测到本地修改过的 pricing.json，已备份到 $backup 后按官方版本覆盖。"
            }
        }
    }

    foreach ($rel in @('README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE.md', 'PRIVACY.md', 'package.json', 'package-lock.json', 'config.example.json', 'pricing.json')) {
        $src = Join-Path $repo $rel
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $InstallDir $rel) -Force
        }
    }
    foreach ($dir in @('src', 'web', 'docs', 'scripts')) {
        $src = Join-Path $repo $dir
        $dst = Join-Path $InstallDir $dir
        if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Force $dst | Out-Null }
        & robocopy $src $dst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "复制 $dir 失败（robocopy 退出码 $LASTEXITCODE）" }
    }
    foreach ($pkg in @('sherpa-onnx-node', 'sherpa-onnx-win-x64')) {
        $src = Join-Path $repo "node_modules\$pkg"
        if (-not (Test-Path -LiteralPath $src)) { continue }
        $dst = Join-Path $InstallDir "node_modules\$pkg"
        $parent = Split-Path -Parent $dst
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force $parent | Out-Null }
        & robocopy $src $dst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "复制 node_modules\$pkg 失败（robocopy 退出码 $LASTEXITCODE）" }
    }

    $manifestScript = Join-Path $repo 'scripts\install-manifest.mjs'
    & node $manifestScript build $InstallDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "生成安装清单失败（退出码 $LASTEXITCODE）" }
    Write-Host '[gateway-only] 网关运行文件与 install-manifest.json 已同步。'

    if ($NoReload) {
        Write-Host '[gateway-only] 指定 -NoReload：未发送 gateway.restart；下次网关/应用重启后生效。'
        exit 0
    }

    $restartScript = Join-Path $PSScriptRoot 'restart-gateway.mjs'
    & node $restartScript --user-root $UserRoot --wait --wait-timeout-ms 30000 --interval-ms 250
    $restartExit = $LASTEXITCODE
    if ($restartExit -eq 3) {
        throw '网关仍有活动轮次，gateway.restart 被拒绝；文件已同步，请等待轮次结束后重跑或手动重启。'
    }
    if ($restartExit -ne 0) {
        throw "gateway.restart 失败（restart-gateway.mjs 退出码 $restartExit）；桌面壳仍在运行，可查看 desktop-gateway.log。"
    }
    Write-Host '[gateway-only] 网关已由桌面壳原地重启；桌面窗口保持打开，页面会自动重连并刷新资源。'
    exit 0
}

function Get-InstalledProcesses {
    # 注意：安装目录下的 runtime\node\node.exe 可能被其它进程借用运行（例如浏览器扩展宿主，
    # 命令行形如 browser-bridge/host/bridge-host.mjs，父进程是浏览器）；它不属于智序之灵应用进程，
    # 也不占用待同步的 web/src 文件，不能纳入关闭/强杀范围——否则同步会被“宿主存活 + 浏览器自动重拉”卡住。
    Get-CimInstance Win32_Process | Where-Object {
        $isAppExe = $_.Name -eq 'zhixu-ling.exe' -and $_.ExecutablePath -and
            $_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)
        $isAppNode = $_.Name -eq 'node.exe' -and $_.CommandLine -and
            $_.CommandLine.IndexOf($InstallDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
            $_.CommandLine -notmatch 'browser-bridge[\\/]+host[\\/]+bridge-host'
        $isAppExe -or $isAppNode
    }
}

$running = @(Get-InstalledProcesses)
if ($running.Count -gt 0 -and -not $Restart) {
    throw "请先关闭正在运行的智序之灵（$InstallDir）再同步；或加 -Restart 自动关闭并在同步后重新启动。"
}
$wasRunning = $running.Count -gt 0
if ($wasRunning -and $WaitForIdle) {
    $preflightScript = Join-Path $PSScriptRoot 'update-preflight.mjs'
    Write-Host "[sync] 等待活动轮次结束（最多 $IdleTimeoutSec 秒）..."
    & node $preflightScript --user-root $UserRoot --wait --wait-timeout-ms ($IdleTimeoutSec * 1000) --interval-ms $IdlePollIntervalMs
    $preflightExit = $LASTEXITCODE
    if ($preflightExit -eq 3) {
        throw '智灵仍有会话正在运行；已停止同步且未关闭进程。请等待本轮结束后重试，或确认可中断后去掉 -WaitForIdle 再使用 -Restart。'
    }
    if ($preflightExit -ne 0) {
        throw "重启前预检失败（update-preflight.mjs 退出码 $preflightExit）；为避免打断活动会话，已停止同步。"
    }
    Write-Host '[sync] 预检通过：当前没有活动轮次。'
}
if ($wasRunning) {
    Write-Host '[sync] 安装版正在运行，先关闭...'
    foreach ($proc in (Get-Process -Name 'zhixu-ling' -ErrorAction SilentlyContinue)) {
        if ($proc.Path -and $proc.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) {
            $null = $proc.CloseMainWindow()
        }
    }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline -and @(Get-InstalledProcesses).Count -gt 0) {
        Start-Sleep -Milliseconds 500
    }
    $left = @(Get-InstalledProcesses)
    if ($left.Count -gt 0) {
        foreach ($proc in $left) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 2
    }
    if (@(Get-InstalledProcesses).Count -gt 0) {
        throw '无法关闭正在运行的智序之灵，请手动关闭后重试。'
    }
}

if (-not $NoBuild) {
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $cargo) {
        throw '未找到 cargo，无法构建桌面壳；请安装 Rust 工具链，或用 -NoBuild 仅同步源码/前端。'
    }
    Push-Location $repo
    try {
        & cargo build --release --manifest-path (Join-Path $repo 'desktop\src-tauri\Cargo.toml')
        if ($LASTEXITCODE -ne 0) { throw "cargo build 失败（退出码 $LASTEXITCODE）" }
    } finally {
        Pop-Location
    }
    $builtExe = Join-Path $repo 'desktop\src-tauri\target\release\zhixu-ling.exe'
    if (-not (Test-Path -LiteralPath $builtExe)) { throw "未找到构建产物：$builtExe" }
    Copy-Item -LiteralPath $builtExe -Destination (Join-Path $InstallDir 'zhixu-ling.exe') -Force
}

. (Join-Path $PSScriptRoot 'lib\sha256.ps1')

# pricing.json 属官方核心文件（已纳入 install-manifest）：若用户手工改过（当前哈希与清单记录不一致），先备份再覆盖，避免静默丢失。
$pricingSrc = Join-Path $repo 'pricing.json'
$pricingDst = Join-Path $InstallDir 'pricing.json'
if ((Test-Path -LiteralPath $pricingSrc) -and (Test-Path -LiteralPath $pricingDst)) {
    $dstHash = Get-Sha256Hex $pricingDst
    $srcHash = Get-Sha256Hex $pricingSrc
    if ($dstHash -ne $srcHash) {
        $expected = $null
        $manifestPath = Join-Path $InstallDir 'install-manifest.json'
        if (Test-Path -LiteralPath $manifestPath) {
            try {
                $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($manifest.files -and $manifest.files.PSObject.Properties['pricing.json']) {
                    $expected = [string]$manifest.files.PSObject.Properties['pricing.json'].Value.sha256
                }
            } catch {
                $expected = $null
            }
        }
        $userModified = (-not $expected) -or ($dstHash -ne $expected.ToUpperInvariant())
        if ($userModified) {
            # 测试可用 17 位时间戳环境变量固定备份名，以覆盖同毫秒重名的 -1 分支。
            $stampOverride = $env:ZHIXU_LING_SYNC_BACKUP_STAMP
            $stamp = if ($stampOverride -and $stampOverride -match '^\d{17}$') { $stampOverride } else { Get-Date -Format 'yyyyMMddHHmmssfff' }
            $backup = Join-Path $InstallDir "pricing.json.bak-$stamp"
            $counter = 1
            while (Test-Path -LiteralPath $backup) {
                $backup = Join-Path $InstallDir "pricing.json.bak-$stamp-$counter"
                $counter++
            }
            Copy-Item -LiteralPath $pricingDst -Destination $backup -Force
            Write-Host "[sync] 检测到本地修改过的 pricing.json，已备份到 $backup 后按官方版本覆盖；自定义价格表请放到用户目录并在 config.json 用 pricingPath 指向"
        }
    }
}

foreach ($rel in @('README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE.md', 'PRIVACY.md', 'package.json', 'package-lock.json', 'config.example.json', 'pricing.json')) {
    $src = Join-Path $repo $rel
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $InstallDir $rel) -Force
    }
}
foreach ($dir in @('src', 'web', 'docs', 'scripts')) {
    $src = Join-Path $repo $dir
    $dst = Join-Path $InstallDir $dir
    if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Force $dst | Out-Null }
    & robocopy $src $dst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "复制 $dir 失败（robocopy 退出码 $LASTEXITCODE）" }
}
foreach ($pkg in @('sherpa-onnx-node', 'sherpa-onnx-win-x64')) {
    $src = Join-Path $repo "node_modules\$pkg"
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $InstallDir "node_modules\$pkg"
    $parent = Split-Path -Parent $dst
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force $parent | Out-Null }
    & robocopy $src $dst /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "复制 node_modules\$pkg 失败（robocopy 退出码 $LASTEXITCODE）" }
}

$manifestScript = Join-Path $repo 'scripts\install-manifest.mjs'
if (Test-Path -LiteralPath $manifestScript) {
    & node $manifestScript build $InstallDir
    if ($LASTEXITCODE -ne 0) { throw "生成安装清单失败（退出码 $LASTEXITCODE）" }
}

$version = (Get-Content -LiteralPath (Join-Path $InstallDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host "[sync] 已同步仓库运行文件到 $InstallDir（版本 $version）"
Write-Host '[sync] 未改动 dsh-tools / runtime / runtime-node_modules / 版本号 / zip（已镜像语音依赖）；已重建 install-manifest.json'

if ($wasRunning) {
    # 用临时计划任务以交互用户启动，避免从自动化进程树拉起后被回收。
    $exe = Join-Path $InstallDir 'zhixu-ling.exe'
    $started = $false
    $taskName = 'ZhixuLing-Sync-Relaunch-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    try {
        $action = New-ScheduledTaskAction -Execute $exe -WorkingDirectory $InstallDir
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5)
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
        Start-ScheduledTask -TaskName $taskName
        Start-Sleep -Seconds 3
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
        $started = @(Get-InstalledProcesses).Count -gt 0
    } catch {
        $started = $false
    }
    if (-not $started) {
        try {
            Start-Process -FilePath $exe -WorkingDirectory $InstallDir
            Start-Sleep -Seconds 2
            $started = @(Get-InstalledProcesses).Count -gt 0
        } catch {
            $started = $false
        }
    }
    if ($started) {
        Write-Host '[sync] 已重新启动安装版智序之灵'
    } else {
        Write-Host '[sync] 未能自动重新启动，请双击桌面「智序之灵」'
    }
}
exit 0
