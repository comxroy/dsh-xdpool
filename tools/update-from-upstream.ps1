#!/usr/bin/env pwsh
<#
.SYNOPSIS
  dsh-xdpool fork 一键更新：同步上游、重放补丁、冒烟、测试、构建、部署。

.DESCRIPTION
  本 fork 的定制全部落在两类位置：
    1. vendor/channel-pack/pack.js —— 由 tools/patch-pack-*.mjs 幂等注入（7 个 [xdpool-local] 标记）
    2. src/client/* 与 src/version.ts —— 直接改在源码里，随 git 合并保留

  所以每次上游发版后的固定动作是「合并 + 重放补丁 + 验证 + 构建 + 部署」。
  本脚本把 CUSTOMIZATIONS.md 里的五步命令串成一条，任何一步失败都会立刻停下，
  不会把半成品装进 profile。

  默认行为：从 origin/main 快进（适合你在 GitHub 上已合并上游后的场景）。
  进阶用法：-MergeUpstream 直接从 upstream/main 合到本地（以后可以完全不去 GitHub）。

.PARAMETER MergeUpstream
  不从 origin/main 快进，而是直接 `git fetch upstream` + `git merge upstream/main`。
  有冲突会停下并把冲突文件列出来，不会自动解决。

.PARAMETER SkipTests
  跳过全量 vitest（约 10 秒），仍保留 88 项 pack 补丁冒烟。

.PARAMETER Profile
  DSH profile 目录，默认 %USERPROFILE%\.dsh\profiles\desktop。

.PARAMETER NoDeploy
  只构建不部署（用于先看构建结果）。

.EXAMPLE
  pwsh -File tools\update-from-upstream.ps1

.EXAMPLE
  pwsh -File tools\update-from-upstream.ps1 -MergeUpstream
#>
[CmdletBinding()]
param(
  [switch]$MergeUpstream,
  [switch]$SkipTests,
  [switch]$NoDeploy,
  [string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop')
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repo

$logDir = Join-Path $repo '.update-logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $logDir "update-$stamp.log"

function Say([string]$text) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text
  Write-Host $line
  Add-Content -Path $log -Value $line
}

function Fail([string]$text) {
  Say "失败：$text"
  Say "日志：$log"
  exit 1
}

function Step([string]$exe, [string[]]$argv, [string]$label, [string]$mustContain) {
  Say "==> $label"
  $out = & $exe @argv 2>&1
  $code = $LASTEXITCODE
  $out | ForEach-Object { $_ } | Tee-Object -FilePath $log -Append | Out-Null
  # 只回显尾部，避免长输出刷屏
  $tail = @($out | Select-Object -Last 12)
  $tail | ForEach-Object { Write-Host "    $_" }
  if ($code -ne 0) { Fail "$label 退出码 $code" }
  if ($mustContain) {
    $joined = ($out | Out-String)
    if ($joined -notmatch $mustContain) { Fail "$label 的输出里找不到 '$mustContain'" }
  }
}

Say "仓库：$repo"
Say "日志：$log"

# ---------- 0. 前置检查 ----------
if (-not (Test-Path 'package.json') -or -not (Test-Path 'vendor/channel-pack/pack.js')) {
  Fail '这不像 dsh-xdpool 仓库根目录（缺 package.json 或 vendor/channel-pack/pack.js）'
}
if (-not (Test-Path 'node_modules/tsdown/package.json')) {
  Fail '缺 node_modules。先按 CUSTOMIZATIONS.md「依赖版本」一节安装（npm install --legacy-peer-deps --ignore-scripts）'
}

# 工作区必须是干净的「实质」状态：lib/ 的行尾噪声不算（构建产物与 HEAD 内容一致时）
git update-index -q --refresh 2>$null | Out-Null
$dirty = @(git status --porcelain --untracked-files=no)
$real = @()
foreach ($entry in $dirty) {
  $path = $entry.Substring(3).Trim()
  $head = (git rev-parse "HEAD:$path" 2>$null)
  $work = (git hash-object $path 2>$null)
  if ($head -ne $work) { $real += $entry }
}
if ($real.Count -gt 0) {
  Say '工作区有未提交的实质改动：'
  $real | ForEach-Object { Write-Host "    $_" }
  Fail '先提交或 stash，再说更新（脚本不会替你丢弃改动）'
}

$before = (Get-Content package.json -Raw | ConvertFrom-Json).version
Say "当前版本：$before"

# ---------- 1. 同步 ----------
if ($MergeUpstream) {
  Say '==> git fetch upstream'
  git fetch upstream --prune 2>&1 | ForEach-Object { Write-Host "    $_" }
  if ($LASTEXITCODE -ne 0) { Fail 'git fetch upstream 失败（检查网络/代理）' }
  Say '==> git merge upstream/main'
  git merge upstream/main --no-edit 2>&1 | ForEach-Object { Write-Host "    $_" }
  if ($LASTEXITCODE -ne 0) {
    $conflicts = @(git diff --name-only --diff-filter=U)
    if ($conflicts.Count -gt 0) {
      Say '有冲突，需要人工解决后再跑本脚本：'
      $conflicts | ForEach-Object { Write-Host "    $_" }
    }
    Fail 'git merge 未完成'
  }
} else {
  Say '==> git fetch origin'
  git fetch origin --prune 2>&1 | ForEach-Object { Write-Host "    $_" }
  if ($LASTEXITCODE -ne 0) { Fail 'git fetch origin 失败（检查网络/代理）' }
  $behind = [int](git rev-list --count 'HEAD..origin/main')
  Say "落后 origin/main $behind 个提交"
  if ($behind -gt 0) {
    Say '==> git merge --ff-only origin/main'
    git merge --ff-only origin/main 2>&1 | ForEach-Object { Write-Host "    $_" }
    if ($LASTEXITCODE -ne 0) { Fail '无法快进：本地有 origin/main 之外的提交。先处理分支关系，或改用 -MergeUpstream' }
  } else {
    Say '本地已是 origin/main 最新，继续做一次幂等校验'
  }
}

$after = (Get-Content package.json -Raw | ConvertFrom-Json).version
Say "目标版本：$after"

# ---------- 2. 重放 7 个 pack 补丁 ----------
$patches = @(
  'tools/patch-pack-raccoon-thinking-levels.mjs',
  'tools/patch-pack-raccoon-hardening.mjs',
  'tools/patch-pack-codearts-effort-labels.mjs',
  'tools/patch-pack-catalog-ttl.mjs',
  'tools/patch-pack-catalog-refresh.mjs',
  'tools/patch-pack-checkin-run-now.mjs',
  'tools/patch-pack-checkin-daily-timer.mjs'
)
foreach ($p in $patches) {
  Step 'node' @($p) "补丁 $([IO.Path]::GetFileName($p))" '(already patched|patched|PATCHED)'
}

# ---------- 3. 冒烟 ----------
Step 'node' @('tools/smoke-pack-patches.mjs') 'pack 补丁冒烟（88 项）' '0 failed'

# ---------- 4. 全量测试 ----------
if (-not $SkipTests) {
  Step 'node' @('node_modules/vitest/vitest.mjs', 'run') '全量 vitest' 'Test Files.*passed'
} else {
  Say '已跳过全量 vitest（-SkipTests）'
}

# ---------- 5. 构建 ----------
# 仓库路径不能含中文，否则 rolldown-plugin-dts 写临时目录失败
New-Item -ItemType Directory -Force '.tmpbuild' | Out-Null
$origTemp = $env:TEMP
$origTmp = $env:TMP
$env:TEMP = (Join-Path $repo '.tmpbuild')
$env:TMP = $env:TEMP
try {
  Step 'node' @('node_modules/tsdown/dist/run.mjs') '构建（tsdown）' 'Build complete'
} finally {
  $env:TEMP = $origTemp
  $env:TMP = $origTmp
}

# 构建漂移提示：仓库提交的 lib/* 是上游 CI 产物，本地构建应逐字节一致
$drift = @()
foreach ($f in @('lib/index.js', 'lib/index.d.ts', 'lib/bin.js', 'lib/client.js')) {
  $head = (git rev-parse "HEAD:$f" 2>$null)
  $work = (git hash-object $f 2>$null)
  if ($head -ne $work) { $drift += $f }
}
if ($drift.Count -gt 0) {
  Say "注意：以下构建产物与仓库提交内容不同（源码若未提交改动则属正常）：$($drift -join ', ')"
} else {
  Say '构建产物与仓库提交逐字节一致（无漂移）'
  # 内容一致、只是 autocrlf 行尾噪声时把工作区还原，避免每次更新后 lib/ 一直显示 M
  git checkout -- lib/ 2>$null
}

# ---------- 6. 部署 ----------
if ($NoDeploy) {
  Say '已跳过部署（-NoDeploy）'
} else {
  Step 'node' @('tools/deploy-to-profile.mjs', '--profile', $Profile) '部署到 profile' '7 项定制补丁标记'
  $installed = Join-Path $Profile 'node_modules/dsh-xdpool/package.json'
  if (Test-Path $installed) {
    $installedVersion = (Get-Content $installed -Raw | ConvertFrom-Json).version
    Say "已安装版本：$installedVersion"
    if ($installedVersion -ne $after) { Fail "安装版本 $installedVersion 与目标 $after 不一致" }
  }
}

Say ''
Say '完成。'
Say "  版本：$before -> $after"
Say '  后端（lib/index.js、vendor/channel-pack/pack.js）：重启 DSH 生效'
Say '  前端（lib/client.js）：刷新页面即可'
Say "  旧产物备份：C:\xdpool-backups（最新一份见部署输出）"