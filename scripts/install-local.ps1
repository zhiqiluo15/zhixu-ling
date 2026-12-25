# Install this self-use release into a normal per-user application directory and create
# Desktop / Start Menu shortcuts that point straight to the installed exe.
# Run from the release package folder (which contains zhixu-ling.exe).
param(
    [string]$InstallDir = '',
    [switch]$NoDesktopShortcut,
    [switch]$NoStartMenuShortcut
)

$ErrorActionPreference = 'Stop'
if (-not $InstallDir) {
    $InstallDir = if ($env:ZHIXU_LING_INSTALL_DIR) { $env:ZHIXU_LING_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\zhixu-ling' }
}
$source = $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $source 'zhixu-ling.exe'))) {
    throw "未在 $source 找到 zhixu-ling.exe；请在发布包目录内运行本脚本。"
}
if (-not (Test-Path -LiteralPath (Join-Path $source 'src\main.ts'))) {
    throw "发布包不完整：缺少 src\main.ts"
}

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$sourceFull = [System.IO.Path]::GetFullPath($source)
if ($InstallDir -eq $sourceFull) {
    throw '安装目录不能与发布包目录相同。'
}

$running = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and ($_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase))
}
if ($running) {
    throw "请先关闭正在运行的智序之灵（$InstallDir）再安装/更新。"
}

$userRoot = if ($env:ZHIXU_LING_ROOT) { $env:ZHIXU_LING_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }

# 与 NSIS 安装器一致：整目录替换前先备份旧安装中被修改/新增的核心文件。
$backupScript = Join-Path $PSScriptRoot 'scripts\backup-local-modifications.ps1'
if ((Test-Path -LiteralPath (Join-Path $InstallDir 'install-manifest.json') -PathType Leaf) -and
    (Test-Path -LiteralPath $backupScript -PathType Leaf)) {
    & $backupScript -InstallDir $InstallDir -UserRoot $userRoot
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "升级前备份失败（退出码 $LASTEXITCODE），已取消安装。" }
}

$parent = Split-Path -Parent $InstallDir
if ($parent) { New-Item -ItemType Directory -Force $parent | Out-Null }
$staging = "$InstallDir.staging-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force $staging | Out-Null
try {
    Copy-Item -Path (Join-Path $source '*') -Destination $staging -Recurse -Force
    if (Test-Path -LiteralPath $InstallDir) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
    }
    Move-Item -LiteralPath $staging -Destination $InstallDir
} catch {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
    throw
}

$exe = Join-Path $InstallDir 'zhixu-ling.exe'
$themeIcon = Join-Path $userRoot 'data\desktop-icon.ico'
$fallbackIcon = Join-Path $InstallDir 'desktop\src-tauri\icons\icon.ico'
$icon = if (Test-Path -LiteralPath $themeIcon) { "$themeIcon,0" } else { "$fallbackIcon,0" }

function New-AppShortcut([string]$Path) {
    $dir = Split-Path -Parent $Path
    if ($dir) { New-Item -ItemType Directory -Force $dir | Out-Null }
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($Path)
    $sc.TargetPath = $exe
    $sc.WorkingDirectory = $InstallDir
    $sc.IconLocation = $icon
    $sc.Description = '智序之灵'
    $sc.Save()
}

if (-not $NoDesktopShortcut) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $link = Join-Path $desktop '智序之灵.lnk'
    New-AppShortcut $link
    Write-Output "[install] 桌面快捷方式 -> $link"
}
if (-not $NoStartMenuShortcut) {
    $programs = [Environment]::GetFolderPath('Programs')
    if ($programs) {
        $link = Join-Path $programs '智序之灵.lnk'
        New-AppShortcut $link
        Write-Output "[install] 开始菜单快捷方式 -> $link"
    }
}

# 智灵只接智序（2026-12-23）：安装包内置智序运行时（zhixu/）。post-install 会写安装标记，
# 并把仍指向旧 DSH（或已失效）的 config.json 的 dsh.bin 迁移到内置运行时；其余用户配置保持原样。
$postInstall = Join-Path $InstallDir 'scripts\post-install.ps1'
if (Test-Path -LiteralPath $postInstall -PathType Leaf) {
    & $postInstall -InstallDir $InstallDir -UserRoot $userRoot
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "安装后处理失败（退出码 $LASTEXITCODE）" }
}

Write-Output "[install] 已安装到 $InstallDir"
Write-Output "[install] 双击桌面/开始菜单的「智序之灵」即可启动；配置与数据在 $userRoot"
Write-Output "[install] 卸载：运行安装目录下的 uninstall.ps1（数据默认保留，加 -PurgeData 才删除数据）"
