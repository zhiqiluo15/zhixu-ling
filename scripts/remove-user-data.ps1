# 卸载时仅在用户明确选择“同时删除数据”后调用。带路径安全护栏，拒绝删除盘根/用户目录/安装目录。
param(
    [string]$UserRoot = '',
    [Parameter(Mandatory = $true)][string]$InstallDir
)

$ErrorActionPreference = 'Stop'
if (-not $UserRoot) {
    $UserRoot = if ($env:ZHIXU_LING_ROOT) { $env:ZHIXU_LING_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }
}
$UserRoot = [System.IO.Path]::GetFullPath($UserRoot).TrimEnd('\')
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($UserRoot.Length -le 3) { throw "拒绝删除盘根目录：$UserRoot" }
if ($UserRoot -eq $InstallDir) { throw '用户数据目录与安装目录相同，拒绝删除。' }
if ($InstallDir.StartsWith($UserRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "安装目录位于用户数据根内，递归删除会连程序与未知文件一起删除，拒绝执行：$UserRoot"
}
if ($UserRoot -eq [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')) { throw '拒绝删除用户主目录。' }
if ($UserRoot -eq $env:LOCALAPPDATA -or $UserRoot -eq $env:APPDATA) { throw '拒绝删除 AppData 根目录。' }
if (-not (Test-Path -LiteralPath $UserRoot -PathType Container)) {
    Write-Output "[purge] 用户数据目录不存在：$UserRoot"
    exit 0
}
$configPath = Join-Path $UserRoot 'config.json'
$dataDir = Join-Path $UserRoot 'data'
$looksLikeZhixu = Test-Path -LiteralPath $configPath -PathType Leaf
if (-not $looksLikeZhixu -and (Test-Path -LiteralPath $dataDir -PathType Container)) {
    $markers = @('sessions', 'dsh-home', 'usage', 'credentials.env', 'token', 'location.json', 'identity.patch.yml')
    $looksLikeZhixu = $markers | Where-Object { Test-Path -LiteralPath (Join-Path $dataDir $_) } | Select-Object -First 1
}
if (-not $looksLikeZhixu) {
    throw "目录不像智序之灵用户数据根（需要 config.json，或 data 下存在 sessions/dsh-home/usage/token 等标记），拒绝删除：$UserRoot"
}
Remove-Item -LiteralPath $UserRoot -Recurse -Force
Write-Output "[purge] 已删除用户数据目录：$UserRoot"
exit 0
