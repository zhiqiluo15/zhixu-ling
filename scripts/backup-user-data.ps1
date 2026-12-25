<#
.SYNOPSIS
  备份智序之灵用户数据（会话/配置/凭据/导出）到带时间戳的 zip，并做轮转保留。

.DESCRIPTION
  只备份不可再生的用户数据：user 根下的 config.json*.bak、github-recovery-codes.txt，
  data\sessions*、data\*.json/.jsonl/.yml、credentials.env、token，以及 exports\。
  默认排除可再生的大型运行时缓存：data\webview2\（壳 WebView2 用户目录）、
  data\upstream-tmp\（自动化浏览器临时 profile/缓存）与所有 *.log。
  凭据文件会一并打包（用于整机灾难恢复），因此备份目录必须留在本机可信磁盘，
  不要放入 Obsidian/同步盘/公开仓库。

  兼容 Windows PowerShell 5.1（计划任务用 powershell.exe 运行）。

.PARAMETER UserRoot
  智灵用户数据根，默认环境变量 ZHIXU_LING_USER_ROOT；未设置时用标准安装布局
  %LOCALAPPDATA%\zhixu-ling。自定义/绿色版布局（如 <安装根>\user）请显式传参。

.PARAMETER BackupDir
  zip 与 .sha256.txt 输出目录，默认 %LOCALAPPDATA%\zhixu-ling-backups（在用户数据根之外，
  避免把备份包递归打包）；本机自用可指定其他磁盘，如 <交付目录>\zhixu-ling-backups。

.PARAMETER Keep
  保留最新的 N 份 zip（连同其 sha256 侧车文件），旧的删除；0 表示不清理。默认 8。

.PARAMETER Stamp
  覆盖时间戳（测试用），格式 yyyyMMdd-HHmmss。

.PARAMETER IncludeCaches
  连 webview2/upstream-tmp 缓存与 *.log 一起打包（完整冷备，体积可能数十 MB）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-user-data.ps1
#>
[CmdletBinding()]
param(
  [string]$UserRoot = $(if ($env:ZHIXU_LING_USER_ROOT) { $env:ZHIXU_LING_USER_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }),
  [string]$BackupDir = (Join-Path $env:LOCALAPPDATA 'zhixu-ling-backups'),
  [int]$Keep = 8,
  [string]$Stamp = (Get-Date -Format 'yyyyMMdd-HHmmss'),
  [switch]$IncludeCaches
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

if ([string]::IsNullOrWhiteSpace($UserRoot)) { throw 'UserRoot 不能为空' }
$UserRoot = [System.IO.Path]::GetFullPath($UserRoot.Trim()).TrimEnd('\')
if (-not (Test-Path -LiteralPath $UserRoot -PathType Container)) { throw "UserRoot 不存在或不是目录: $UserRoot" }
if ([string]::IsNullOrWhiteSpace($BackupDir)) { throw 'BackupDir 不能为空' }
$BackupDir = [System.IO.Path]::GetFullPath($BackupDir.Trim()).TrimEnd('\')

# 备份目录落在用户数据根内会把历史备份（甚至正在写入的 zip）递归打进新包，必须拒绝。
$rootWithSep = $UserRoot + '\'
if ($BackupDir.Equals($UserRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    $BackupDir.StartsWith($rootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "BackupDir 不能位于 UserRoot 之内（避免递归打包）: BackupDir=$BackupDir UserRoot=$UserRoot"
}
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$zipPath = Join-Path $BackupDir ("zhixu-ling-user-backup-{0}.zip" -f $Stamp)
if (Test-Path -LiteralPath $zipPath) { throw "备份已存在（避免覆盖）: $zipPath" }

# 相对路径前缀（统一用反斜杠、OrdinalIgnoreCase 比较）。
$excludeDirPrefixes = @('data\webview2\', 'data\upstream-tmp\')
$excludeFileSuffixes = @('.log')

$allFiles = Get-ChildItem -LiteralPath $UserRoot -Recurse -File -Force -ErrorAction Stop
$entries = 0
$sourceBytes = [int64]0
$skipped = New-Object System.Collections.Generic.List[string]

$fileStream = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
try {
  $zip = New-Object System.IO.Compression.ZipArchive($fileStream, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($file in $allFiles) {
      $relative = $file.FullName.Substring($UserRoot.Length).TrimStart('\', '/') -replace '/', '\'

      if (-not $IncludeCaches) {
        $skip = $false
        foreach ($prefix in $excludeDirPrefixes) {
          if ($relative.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { $skip = $true; break }
        }
        if (-not $skip) {
          foreach ($suffix in $excludeFileSuffixes) {
            if ($relative.EndsWith($suffix, [System.StringComparison]::OrdinalIgnoreCase)) { $skip = $true; break }
          }
        }
        if ($skip) { continue }
      }

      $entryName = 'zhixu-ling-user/' + ($relative -replace '\\', '/')
      try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
          $zip, $file.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
        $entries++
        $sourceBytes += [int64]$file.Length
      } catch {
        # 计划任务无人值守：个别文件被独占/读取失败不应让整份备份报废；记录到清单。
        $skipped.Add(("{0} :: {1}" -f $relative, $_.Exception.Message)) | Out-Null
      }
    }

    $manifest = [ordered]@{
      schemaVersion = 1
      kind          = 'zhixu-ling-user-backup'
      stamp         = $Stamp
      createdAt     = (Get-Date).ToString('o')
      host          = $env:COMPUTERNAME
      userRoot      = $UserRoot
      entries       = $entries
      sourceBytes   = $sourceBytes
      cachesIncluded = [bool]$IncludeCaches
      excludedDirPrefixes = if ($IncludeCaches) { @() } else { $excludeDirPrefixes }
      excludedFileSuffixes = if ($IncludeCaches) { @() } else { $excludeFileSuffixes }
      skipped       = $skipped.ToArray()
    } | ConvertTo-Json -Depth 4

    $manifestEntry = $zip.CreateEntry('zhixu-ling-user/backup-manifest.json')
    $writer = New-Object System.IO.StreamWriter($manifestEntry.Open(), (New-Object System.Text.UTF8Encoding($false)))
    try { $writer.Write($manifest) } finally { $writer.Dispose() }
  } finally {
    $zip.Dispose()
  }
} finally {
  $fileStream.Dispose()
}

if ($entries -eq 0) {
  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  throw "备份条目为 0，已删除空压缩包: $zipPath"
}

# 直接用 .NET 算 SHA256，避免依赖 Get-FileHash cmdlet/模块路径（计划任务与子进程环境更稳）。
$sha256 = [System.Security.Cryptography.SHA256]::Create()
try {
  $readStream = [System.IO.File]::OpenRead($zipPath)
  try { $hashBytes = $sha256.ComputeHash($readStream) } finally { $readStream.Dispose() }
} finally { $sha256.Dispose() }
$hash = ([BitConverter]::ToString($hashBytes) -replace '-', '')
[System.IO.File]::WriteAllText(
  "$zipPath.sha256.txt",
  ("{0}  {1}{2}" -f $hash, [System.IO.Path]::GetFileName($zipPath), [Environment]::NewLine),
  (New-Object System.Text.ASCIIEncoding)
)

$removed = 0
if ($Keep -gt 0) {
  Get-ChildItem -LiteralPath $BackupDir -Filter 'zhixu-ling-user-backup-*.zip' -File |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $Keep |
    ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
      $sidecar = "$($_.FullName).sha256.txt"
      if (Test-Path -LiteralPath $sidecar) { Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue }
      $removed++
    }
}

$zipMb = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 2)
$srcMb = [math]::Round($sourceBytes / 1MB, 2)
Write-Output ("BACKUP_OK path={0} entries={1} sourceMB={2} zipMB={3} skipped={4} rotated={5} sha256={6}" -f `
  $zipPath, $entries, $srcMb, $zipMb, $skipped.Count, $removed, $hash)
if ($skipped.Count -gt 0) { $skipped | ForEach-Object { Write-Warning ("SKIPPED " + $_) } }
