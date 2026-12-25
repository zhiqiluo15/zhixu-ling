# 安装/升级前关闭指定安装目录中的智序之灵及其网关。
param([Parameter(Mandatory = $true)][string]$InstallDir)

$ErrorActionPreference = 'Stop'
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$targets = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($InstallDir + '\', [System.StringComparison]::OrdinalIgnoreCase)) -or
    ($_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($InstallDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
})
foreach ($process in $targets) {
    try {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
        Write-Output "[close] stopped $($process.Name) ($($process.ProcessId))"
    } catch {
        Write-Warning "[close] 无法结束进程 $($process.ProcessId)：$($_.Exception.Message)"
    }
}
if ($targets.Count -gt 0) { Start-Sleep -Seconds 2 }
exit 0
