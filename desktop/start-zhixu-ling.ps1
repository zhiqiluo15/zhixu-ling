# Self-use launcher: start the release desktop shell via a signed Windows host
# (PowerShell direct CreateProcess) so Explorer's SmartScreen reputation prompt
# is not triggered by the unsigned locally built exe.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'desktop\src-tauri\target\release\zhixu-ling.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show(
        "找不到桌面程序：`n$exe`n`n请先在 $root 运行：npm run desktop:build",
        '智序之灵'
    ) | Out-Null
    exit 1
}
Set-Location -LiteralPath $root
& $exe
