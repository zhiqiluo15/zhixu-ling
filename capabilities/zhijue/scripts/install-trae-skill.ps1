# 把智觉导演契约安装为 TRAE 工作区 skill。
# 权威源是本仓 skills/zhijue-director/SKILL.md；本脚本做可重复复制（TRAE 从 .trae/skills 发现）。
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$src = Join-Path $root 'skills\zhijue-director\SKILL.md'
$dstDir = 'T:\mostidea\.trae\skills\zhijue-director'
if (-not (Test-Path $src)) { throw "找不到契约文件：$src" }
New-Item -ItemType Directory -Force $dstDir | Out-Null
Copy-Item $src (Join-Path $dstDir 'SKILL.md') -Force
Write-Host "[zhijue] skill installed -> $(Join-Path $dstDir 'SKILL.md')"
