# 在官方升级覆盖程序文件之前，备份旧安装中被用户修改或新增的核心文件。
# 只处理安装清单覆盖的核心运行/安装文件；用户数据目录不会被修改。
# 固定文件与目录需与 src/install-integrity.ts 保持一致。
param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [string]$UserRoot = '',
    [string]$BackupRoot = '',
    [string]$Stamp = ''
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\sha256.ps1')

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
if (-not (Test-Path -LiteralPath $InstallDir -PathType Container)) {
    throw "安装目录不存在：$InstallDir"
}
$manifestPath = Join-Path $InstallDir 'install-manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Output '[backup] 未找到 install-manifest.json（旧版/开发目录），跳过核心文件差异备份。'
    exit 0
}

if (-not $UserRoot) {
    $UserRoot = if ($env:ZHIXU_LING_ROOT) { $env:ZHIXU_LING_ROOT } else { Join-Path $env:LOCALAPPDATA 'zhixu-ling' }
}
if (-not $BackupRoot) { $BackupRoot = Join-Path $UserRoot 'install-backups' }
if (-not $Stamp) { $Stamp = Get-Date -Format 'yyyyMMddHHmmssfff' }
if ($Stamp -notmatch '^\d{17}$') { throw "Stamp 必须为 17 位数字，实际为：$Stamp" }
$target = Join-Path $BackupRoot $Stamp
$counter = 1
while (Test-Path -LiteralPath $target) {
    $target = Join-Path $BackupRoot "$Stamp-$counter"
    $counter++
}
$filesRoot = Join-Path $target 'files'
$installPrefix = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$expected = @{}
foreach ($prop in $manifest.files.PSObject.Properties) {
    $expected[$prop.Name] = [string]$prop.Value.sha256
}

$relativeFiles = New-Object System.Collections.Generic.List[string]
foreach ($fixed in @(
    'zhixu-ling.exe', 'package.json', 'package-lock.json', 'pricing.json', 'config.example.json',
    'install.ps1', 'uninstall.ps1', '安装-智序之灵.cmd', '卸载-智序之灵.cmd'
)) {
    if (Test-Path -LiteralPath (Join-Path $InstallDir $fixed) -PathType Leaf) {
        $relativeFiles.Add($fixed)
    }
}
foreach ($dir in @('src', 'web', 'scripts')) {
    $absoluteDir = Join-Path $InstallDir $dir
    if (Test-Path -LiteralPath $absoluteDir -PathType Container) {
        Get-ChildItem -LiteralPath $absoluteDir -Recurse -File -Force | ForEach-Object {
            $fullName = [System.IO.Path]::GetFullPath($_.FullName)
            if (-not $fullName.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "文件不在安装目录内：$fullName"
            }
            $relativeFiles.Add($fullName.Substring($installPrefix.Length).Replace('\', '/'))
        }
    }
}

$changed = New-Object System.Collections.Generic.List[string]
$fullRoot = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
foreach ($rel in ($relativeFiles | Sort-Object -Unique)) {
    # 清单来自程序目录，但仍拒绝路径穿越，避免损坏/恶意清单把备份写到别处。
    $full = [System.IO.Path]::GetFullPath((Join-Path $InstallDir ($rel.Replace('/', '\'))))
    if (-not $full.StartsWith($fullRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "非法相对路径：$rel"
    }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }
    $hash = (Get-Sha256Hex $full).ToUpperInvariant()
    $known = $expected.ContainsKey($rel)
    if ($known -and $expected[$rel].ToUpperInvariant() -eq $hash) { continue }

    $destination = Join-Path $filesRoot ($rel.Replace('/', '\'))
    $parent = Split-Path -Parent $destination
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    Copy-Item -LiteralPath $full -Destination $destination -Force
    $changed.Add($rel)
}

if ($changed.Count -eq 0) {
    Write-Output '[backup] 核心文件与安装清单一致，无需备份本地修改。'
    exit 0
}

New-Item -ItemType Directory -Force -Path $target | Out-Null
$report = [ordered]@{
    schemaVersion = 1
    createdAt = (Get-Date).ToString('o')
    installDir = $InstallDir
    previousVersion = [string]$manifest.version
    reason = 'upgrade-local-modifications'
    files = @($changed)
}
$json = $report | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText((Join-Path $target 'backup-report.json'), $json + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Output "[backup] 已备份 $($changed.Count) 个本地修改/新增的核心文件到 $target"
Write-Output "BACKUP_DIR=$target"
