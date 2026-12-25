# Remove a per-user install created by install-local.ps1.
# Config/data in %LOCALAPPDATA%\zhixu-ling are kept unless -PurgeData is given.
param(
    [string]$InstallDir = '',
    [switch]$PurgeData
)

$ErrorActionPreference = 'Stop'
if (-not $InstallDir) {
    $InstallDir = if ($env:ZHIXU_LING_INSTALL_DIR) { $env:ZHIXU_LING_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\zhixu-ling' }
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$rootDir = [System.IO.Path]::GetPathRoot($InstallDir)
if ([string]::IsNullOrWhiteSpace($InstallDir) -or $InstallDir -eq $rootDir) {
    throw '无效的安装目录。'
}
$exe = Join-Path $InstallDir 'zhixu-ling.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    throw "$InstallDir 不是智序之灵的安装目录（缺少 zhixu-ling.exe）。"
}

$running = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and ($_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase))
}
if ($running) {
    throw '请先关闭正在运行的智序之灵再卸载。'
}

function Remove-ShortcutIfOwned([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    try {
        $shell = New-Object -ComObject WScript.Shell
        $sc = $shell.CreateShortcut($Path)
        if ($sc.TargetPath -and $sc.TargetPath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $Path -Force
            Write-Output "[uninstall] 已删除快捷方式 $Path"
        }
    } catch {
        Write-Warning "[uninstall] 无法检查快捷方式 ${Path}: $($_.Exception.Message)"
    }
}

Remove-ShortcutIfOwned (Join-Path ([Environment]::GetFolderPath('Desktop')) '智序之灵.lnk')
$programs = [Environment]::GetFolderPath('Programs')
if ($programs) { Remove-ShortcutIfOwned (Join-Path $programs '智序之灵.lnk') }

Remove-Item -LiteralPath $InstallDir -Recurse -Force
Write-Output "[uninstall] 已删除安装目录 $InstallDir"

$userRoot = if ($env:ZHIXU_LING_ROOT) { $env:ZHIXU_LING_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }
if ($PurgeData) {
    $userRoot = [System.IO.Path]::GetFullPath($userRoot)
    $root2 = [System.IO.Path]::GetPathRoot($userRoot)
    if (-not [string]::IsNullOrWhiteSpace($userRoot) -and $userRoot -ne $root2 -and (Test-Path -LiteralPath $userRoot)) {
        Remove-Item -LiteralPath $userRoot -Recurse -Force
        Write-Output "[uninstall] 已删除配置与数据 $userRoot"
    }
} else {
    Write-Output "[uninstall] 配置与数据保留在 $userRoot（需要删除时加 -PurgeData）"
}
