# 智序浏览器桥 B1 安装脚本（用户级，无需管理员）。
# 做四件事：解析 Node → 生成 run-host.cmd → 生成 Native Messaging manifest →
# 写入 Tabbit/Chromium/Chrome 三个 HKCU NativeMessagingHosts 注册表项。
# 可选 -LoadNow：关闭并以 --load-extension 重启页问（使用真实用户 profile，保留登录态）。
param(
  [string]$NodeExe = "",
  [string]$ExtensionId = "ieebpgafbgknhpemgngdodmjinnbniga",
  [string]$TabbitExe = "D:\Tabbit\Application\Tabbit Browser.exe",
  [switch]$LoadNow,
  [switch]$PatchShortcuts,
  [switch]$NoRegistry
)

$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
$HostMjs = Join-Path $Root "host\bridge-host.mjs"
$ExtDir = Join-Path $Root "extension"
$ManifestPath = Join-Path $Root "com.zhixu.browser_bridge.json"
$WrapperPath = Join-Path $Root "host\run-host.cmd"

if (-not (Test-Path $HostMjs)) { throw "找不到 bridge-host.mjs：$HostMjs" }
if (-not (Test-Path (Join-Path $ExtDir "manifest.json"))) { throw "找不到扩展目录：$ExtDir" }

# 1) 解析 Node 24（智序需要全局 WebSocket/fetch）。
if (-not $NodeExe) {
  if ($env:ZHIXU_LING_NODE -and (Test-Path $env:ZHIXU_LING_NODE)) { $NodeExe = $env:ZHIXU_LING_NODE }
  elseif (Test-Path "T:\zhixu-ling\app\runtime\node\node.exe") { $NodeExe = "T:\zhixu-ling\app\runtime\node\node.exe" }
  else {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source }
  }
}
if (-not $NodeExe -or -not (Test-Path $NodeExe)) { throw "未找到 node.exe，请用 -NodeExe 指定 Node 24+ 路径" }
$nodeVersion = (& $NodeExe --version) 2>$null
Write-Host "[1/4] Node: $NodeExe ($nodeVersion)"

# 2) run-host.cmd（纯 ASCII 包装器，避免 NM 启动时的引号/执行策略问题）。
$wrapper = "@echo off`r`n`"$NodeExe`" `"$HostMjs`" %*`r`n"
[System.IO.File]::WriteAllText($WrapperPath, $wrapper, [System.Text.Encoding]::ASCII)
Write-Host "[2/4] wrapper: $WrapperPath"

# 3) Native Messaging manifest（allowed_origins 锁定固定扩展 ID）。
$manifest = [ordered]@{
  name = "com.zhixu.browser_bridge"
  description = "Zhixu harness browser bridge native messaging host"
  type = "stdio"
  path = $WrapperPath
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($ManifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[3/4] manifest: $ManifestPath"

# 3b) 管道握手 token（已存在则复用，避免页问重启后全部客户端失配）；存仓库外并收紧 ACL。
$TokenDir = if (Test-Path "T:\") { "T:\zhixu-browser-bridge" } else { Join-Path $env:USERPROFILE ".zhixu-browser-bridge" }
New-Item -ItemType Directory -Force -Path $TokenDir | Out-Null
$TokenFile = Join-Path $TokenDir "bridge-token"
if (-not (Test-Path $TokenFile)) {
  $tokenBytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($tokenBytes)
  $tokenHex = -join ($tokenBytes | ForEach-Object { $_.ToString("x2") })
  [System.IO.File]::WriteAllText($TokenFile, $tokenHex, (New-Object System.Text.UTF8Encoding($false)))
  icacls $TokenFile /inheritance:r /grant:r "$($env:USERNAME):(R)" "SYSTEM:(R)" "*S-1-5-32-544:(R)" | Out-Null
  Write-Host "[3b/5] 新建管道 token（ACL：当前用户/SYSTEM/Administrators 只读）：$TokenFile"
} else {
  Write-Host "[3b/5] 复用已有管道 token：$TokenFile"
}
$LocalConfigPath = Join-Path $Root "host\bridge-host.local.json"
[System.IO.File]::WriteAllText($LocalConfigPath, (@{ tokenFile = $TokenFile } | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
try {
  [Environment]::SetEnvironmentVariable("ZHIXU_BROWSER_BRIDGE_TOKEN_FILE", $TokenFile, "User")
  $env:ZHIXU_BROWSER_BRIDGE_TOKEN_FILE = $TokenFile
} catch { Write-Warning "设置 ZHIXU_BROWSER_BRIDGE_TOKEN_FILE 用户环境变量失败：$($_.Exception.Message)" }

# 确保机器相关产物不进 git。
$RepoRoot = Split-Path (Split-Path $Root -Parent) -Parent
$GitIgnorePath = Join-Path $RepoRoot ".gitignore"
$IgnoreEntries = @(
  "zhixu/browser-bridge/host/run-host.cmd",
  "zhixu/browser-bridge/com.zhixu.browser_bridge.json",
  "zhixu/browser-bridge/host/bridge-host.local.json"
)
$giText = if (Test-Path $GitIgnorePath) { Get-Content $GitIgnorePath -Raw } else { "" }
$giAdd = @()
foreach ($entry in $IgnoreEntries) { if ($giText -notmatch [regex]::Escape($entry)) { $giAdd += $entry } }
if ($giAdd.Count -gt 0) { Add-Content -Path $GitIgnorePath -Value ($giAdd -join "`n") -Encoding utf8 }

# 日志默认放 T 盘（若可用），并写入用户环境变量供页问拉起的宿主继承。
$LogFile = if (Test-Path "T:\") { "T:\zhixu-browser-bridge\host.log" } else { Join-Path $env:TEMP "zhixu-browser-bridge-host.log" }
try {
  [Environment]::SetEnvironmentVariable("ZHIXU_BRIDGE_LOG", $LogFile, "User")
  $env:ZHIXU_BRIDGE_LOG = $LogFile
} catch { Write-Warning "设置 ZHIXU_BRIDGE_LOG 用户环境变量失败：$($_.Exception.Message)" }

# 4) 注册表：页问实测读 Chromium hive；同时写 Tabbit 自有 hive 与 Google Chrome hive。
if (-not $NoRegistry) {
  $hives = @(
    "HKCU:\Software\Tabbit\NativeMessagingHosts",
    "HKCU:\Software\Chromium\NativeMessagingHosts",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts"
  )
  foreach ($hive in $hives) {
    $key = Join-Path $hive "com.zhixu.browser_bridge"
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name "(default)" -Value $ManifestPath
    Write-Host "[4/4] registry: $key -> $ManifestPath"
  }
} else {
  Write-Host "[4/4] skipped registry (-NoRegistry)"
}

Write-Host ""
Write-Host "安装完成。扩展 ID 固定为 $ExtensionId" -ForegroundColor Green
Write-Host "加载方式 A（本次验证用）：以 --load-extension 重启页问（真实 profile，保留登录态）："
Write-Host "  & '$TabbitExe' --load-extension=`"$ExtDir`" --restore-last-session"
Write-Host "加载方式 B（长期）：页问扩展页开启开发者模式 → 加载已解压的扩展程序 → 选择 $ExtDir"

if ($PatchShortcuts) {
  # 解包扩展只能经 --load-extension 持久随快捷方式启动（策略强制安装需要 CRX+update URL，留 B3）。
  $extArg = "--load-extension=`"$ExtDir`""
  $shortcutDirs = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('StartMenu'),
    [Environment]::GetFolderPath('CommonStartMenu'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
  ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
  $shell = New-Object -ComObject WScript.Shell
  $patched = 0
  foreach ($dir in $shortcutDirs) {
    Get-ChildItem $dir -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
      $sc = $shell.CreateShortcut($_.FullName)
      if ($sc.TargetPath -notmatch 'Tabbit Browser\.exe$') { return }
      if ($sc.Arguments -match [regex]::Escape($ExtDir)) { return }
      $sc.Arguments = ($sc.Arguments.Trim() + ' ' + $extArg).Trim()
      $sc.Save()
      $patched++
      Write-Host "shortcut patched: $($_.FullName)"
    }
  }
  Write-Host "共修补 $patched 个页问快捷方式（桌面/开始菜单/任务栏）" -ForegroundColor Green
}

if ($LoadNow) {
  if (-not (Test-Path $TabbitExe)) { throw "-LoadNow 失败：找不到页问 $TabbitExe，请用 -TabbitExe 指定" }
  Write-Host ""
  Write-Host "正在关闭现有页问进程并以桥扩展重启（标签页由会话恢复）..." -ForegroundColor Yellow
  Get-Process -Name "Tabbit Browser" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Start-Process -FilePath $TabbitExe -ArgumentList @("--load-extension=`"$ExtDir`"", "--restore-last-session")
  Write-Host "已启动。等待扩展与 native host 上线后运行 smoke-bridge.mjs" -ForegroundColor Green
}
