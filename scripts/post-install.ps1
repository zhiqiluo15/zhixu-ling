# NSIS/脚本安装完成后：写安装标记；已有 config.json 若仍指向旧 DSH（或已失效的 dsh.bin），
# 自动迁移到包内自带的智序运行时（zhixu/，0.1.0）。其余用户配置保持原样。
param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [string]$UserRoot = '',
    [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'zhixu-ling.exe') -PathType Leaf)) {
    throw "安装目录缺少 zhixu-ling.exe：$InstallDir"
}
if (-not $Version) {
    try {
        $pkg = Get-Content -LiteralPath (Join-Path $InstallDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $Version = [string]$pkg.version
    } catch {
        $Version = 'unknown'
    }
}

$marker = [ordered]@{
    schemaVersion = 1
    product = 'zhixu-ling'
    version = $Version
    installedAt = (Get-Date).ToString('o')
    installDir = $InstallDir
}
$markerJson = $marker | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $InstallDir '.zhixu-ling-install.json'), $markerJson + "`n", [System.Text.UTF8Encoding]::new($false))

# 解压后的 zhixu/ 是不含链接的真实文件树；按 junctions.json 用内置 Node 重建 pnpm 目录链接。
$runtimeDir = Join-Path $InstallDir 'zhixu'
$junctionMap = Join-Path $runtimeDir 'junctions.json'
$nodeExe = Join-Path $InstallDir 'runtime\node\node.exe'
if (Test-Path -LiteralPath $junctionMap -PathType Leaf) {
    $ensureScript = Join-Path $runtimeDir 'ensure-links.mjs'
    $restored = $false
    if ((Test-Path -LiteralPath $nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $ensureScript -PathType Leaf)) {
        try {
            $out = & $nodeExe $ensureScript $runtimeDir 2>&1
            if ($LASTEXITCODE -eq 0) { $restored = $true }
            else { Write-Warning "[post-install] 重建智序运行时目录链接失败：$out" }
        } catch {
            Write-Warning "[post-install] 重建智序运行时目录链接失败：$($_.Exception.Message)"
        }
    }
    if (-not $restored) {
        # 兜底：cmd mklink /J（PS 5.1 的 New-Item -ItemType Junction 会写出带 Global\ 前缀的目标，Node 会把它当普通目录）
        try {
            $links = Get-Content -LiteralPath $junctionMap -Raw -Encoding UTF8 | ConvertFrom-Json
            $created = 0
            foreach ($entry in $links) {
                $linkPath = Join-Path $runtimeDir ([string]$entry.path -replace '/', '\')
                if (Test-Path -LiteralPath $linkPath) { continue }
                $linkParent = Split-Path -Path $linkPath -Parent
                if (-not (Test-Path -LiteralPath $linkParent -PathType Container)) {
                    New-Item -ItemType Directory -Path $linkParent -Force | Out-Null
                }
                $targetPath = Join-Path $runtimeDir ([string]$entry.target -replace '/', '\')
                $null = & cmd.exe /c "mklink /J `"$linkPath`" `"$targetPath`"" 2>&1
                if ($LASTEXITCODE -eq 0) { $created++ }
            }
            if ($created -gt 0) { Write-Output "[post-install] 已重建智序运行时目录链接 $created 个。" }
        } catch {
            Write-Warning "[post-install] 重建智序运行时目录链接失败：$($_.Exception.Message)"
        }
    }
}

# NSIS 在 stage manifest 生成后才把安装/卸载入口复制到程序根；安装收尾时按最终落地文件重建清单，
# 避免干净安装后 install-manifest check 立刻报 root installer scripts 为 extra。
$manifestScript = Join-Path $InstallDir 'scripts\install-manifest.mjs'
if ((Test-Path -LiteralPath $nodeExe) -and (Test-Path -LiteralPath $manifestScript)) {
    $manifestOutput = & $nodeExe $manifestScript build $InstallDir 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Output '[post-install] 已按 NSIS 落地文件重建 install-manifest.json。'
    } else {
        Write-Warning "[post-install] 重建 install-manifest.json 失败：$($manifestOutput | Out-String)"
    }
}

if (-not $UserRoot) {
    $UserRoot = if ($env:ZHIXU_LING_ROOT) { $env:ZHIXU_LING_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }
}
$configPath = Join-Path $UserRoot 'config.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    Write-Output '[post-install] 用户配置尚不存在，首次启动会从 config.example.json 创建。'
    exit 0
}

$runtimeBinRel = 'zhixu/node_modules/@zhixu/harness/bin/zhixu.mjs'
$runtimeVersion = ''
$runtimeManifest = Join-Path $InstallDir 'zhixu\runtime.json'
if (Test-Path -LiteralPath $runtimeManifest -PathType Leaf) {
    try {
        $runtimeVersion = [string](Get-Content -LiteralPath $runtimeManifest -Raw -Encoding UTF8 | ConvertFrom-Json).version
    } catch {
        $runtimeVersion = ''
    }
}

try {
    $cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $oldBin = ''
    if ($cfg.PSObject.Properties['dsh'] -and $cfg.dsh -and $cfg.dsh.PSObject.Properties['bin']) {
        $oldBin = [string]$cfg.dsh.bin
    }
    $resolvedOld = ''
    if ($oldBin) {
        if ([System.IO.Path]::IsPathRooted($oldBin)) { $resolvedOld = $oldBin } else { $resolvedOld = Join-Path $InstallDir $oldBin }
    }
    $binMissing = (-not $oldBin) -or (-not (Test-Path -LiteralPath $resolvedOld -PathType Leaf))
    $legacyDsh = ($oldBin -match '(^|[\\/])dsh-tools[\\/]') -or ($oldBin -match '@deepseek-ai[\\/]dsh')
    $bundled = ($oldBin -eq $runtimeBinRel) -or ($oldBin -eq ($runtimeBinRel -replace '/', '\'))
    if ($binMissing -or $legacyDsh -or $bundled) {
        if (-not (Test-Path -LiteralPath (Join-Path $InstallDir ($runtimeBinRel -replace '/', '\')) -PathType Leaf)) {
            Write-Warning '[post-install] 安装目录缺少内置智序运行时（zhixu/），无法迁移 config.json 的 dsh.bin。'
            exit 0
        }
        if (-not $cfg.PSObject.Properties['dsh'] -or -not $cfg.dsh) {
            $cfg | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $cfg.dsh | Add-Member -NotePropertyName bin -NotePropertyValue $runtimeBinRel -Force
        if ($runtimeVersion) {
            $cfg.dsh | Add-Member -NotePropertyName version -NotePropertyValue $runtimeVersion -Force
        }
        $json = $cfg | ConvertTo-Json -Depth 20
        [System.IO.File]::WriteAllText($configPath, $json + "`n", [System.Text.UTF8Encoding]::new($false))
        Write-Output "[post-install] 已把 config.json 的 dsh.bin 迁移到内置智序运行时（$runtimeBinRel，版本 $runtimeVersion）：原值 '$oldBin'"
    } else {
        Write-Output "[post-install] config.json 的 dsh.bin 保持不变（$oldBin）；智灵只接智序，启动时会校验上游。"
    }
} catch {
    Write-Warning "[post-install] 读取或迁移 config.json 失败（不影响程序文件安装）：$($_.Exception.Message)"
    exit 0
}
exit 0