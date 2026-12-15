<#
.SYNOPSIS
Zero-friction local quickstart for brand-new Windows (x64 / ARM64) machines.

.DESCRIPTION
Automatically locates or downloads a SHA-256 verified Node.js 24.15.0 LTS runtime
into user-private cache (no Administrator privileges required, no global Node mutation),
creates .env if missing, installs npm dependencies if missing, and launches the isolated
Sim2Real demo stack (Web workbench + Mock worker + read-only BoardAgent).
#>
param(
  [switch]$Check,
  [switch]$NoOpen,
  [string]$Port = '',
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

if ($Help) {
  Write-Host @"
用法: .\scripts\quickstart.ps1 [选项]

新电脑零门槛体验入口：自动准备经过 SHA-256 校验的 Node.js 24.15.0（无需管理员权限），
自动补齐 .env 与 node_modules，并启动隔离的本地 Sim2Real 体验栈。

选项:
  -Check        仅检查并准备好 Node、.env 和 node_modules 后退出，不常驻启动服务
  -NoOpen       启动体验栈但不自动打开浏览器
  -Port <PORT>  指定 Web 控制台端口（未指定时默认 18102，若被占用自动换空闲端口）
  -Help         显示帮助信息
"@
  exit 0
}

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodeVersion = '24.15.0'

function Test-CompatibleNode([string]$Executable) {
  if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
  & $Executable -e 'const v=process.versions.node.match(/\d+/g).map(Number);process.exit((v[0]===22&&(v[1]>22||(v[1]===22&&v[2]>=2)))||(v[0]===24&&v[1]>=15)||v[0]>=26?0:1)' 2>$null | Out-Null
  return $LASTEXITCODE -eq 0
}

function Get-WindowsTarget {
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
    return @{
      Target = 'win32-arm64'
      Folder = "node-v$NodeVersion-win-arm64"
      Url    = "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-arm64.zip"
      Sha256 = 'c9eb7402eda26e2ba7e44b6727fc85a8de56c5095b1f71ebd3062892211aa116'
    }
  }
  if ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'AMD64') {
    return @{
      Target = 'win32-x64'
      Folder = "node-v$NodeVersion-win-x64"
      Url    = "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-x64.zip"
      Sha256 = 'cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62'
    }
  }
  throw '此脚本需要 64 位 Windows (x64 或 ARM64)。'
}

function Get-FileSha256([string]$FilePath) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = $null
  try {
    $stream = [IO.File]::OpenRead($FilePath)
    return ([BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant())
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
    $sha.Dispose()
  }
}

$RuntimeInfo = Get-WindowsTarget
$CacheBase = if ($env:RDK_PLUGIN_RUNTIME_CACHE) {
  $env:RDK_PLUGIN_RUNTIME_CACHE
} else {
  Join-Path $HOME '.config\rdk-robot-learning-platform\runtimes'
}
$CacheDir = Join-Path (Join-Path $CacheBase ("v$NodeVersion")) $RuntimeInfo.Target
$CachedNode = Join-Path (Join-Path $CacheDir $RuntimeInfo.Folder) 'node.exe'

$Candidates = @()
$PathNode = Get-Command node.exe -ErrorAction SilentlyContinue
if ($PathNode) { $Candidates += $PathNode.Source }
$Candidates += $CachedNode
if ($env:NVM_SYMLINK) { $Candidates += (Join-Path $env:NVM_SYMLINK 'node.exe') }
if ($env:ProgramFiles) { $Candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
if ($env:LOCALAPPDATA) { $Candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
$Candidates += (Join-Path $HOME '.volta\bin\node.exe')

$NodeBin = $null
foreach ($Candidate in ($Candidates | Select-Object -Unique)) {
  if (Test-CompatibleNode $Candidate) {
    $NodeBin = $Candidate
    break
  }
}

$TempDir = $null
try {
  if (-not $NodeBin) {
    New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null
    $DriveRoot = [IO.Path]::GetPathRoot($CacheDir)
    try {
      $Drive = New-Object IO.DriveInfo($DriveRoot)
      if ($Drive.AvailableFreeSpace -lt (256MB)) {
        throw '磁盘空间不足：首次准备 Node 运行环境至少需要 256MB 可用空间。'
      }
    } catch {
      if ($_.Exception.Message -like '*磁盘空间不足*') { throw }
    }
    $TempDir = Join-Path $CacheDir ('.download.' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
    $Archive = Join-Path $TempDir 'node.zip'
    Write-Host "[quickstart] 正在自动准备经过 SHA-256 校验的 Node.js $NodeVersion ($($RuntimeInfo.Target))..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $Downloaded = $false
    for ($Attempt = 1; $Attempt -le 3; $Attempt++) {
      try {
        Invoke-WebRequest -UseBasicParsing -Uri $RuntimeInfo.Url -OutFile $Archive -TimeoutSec 180
        $Downloaded = $true
        break
      } catch {
        if ($Attempt -lt 3) {
          Write-Host "[quickstart] 下载中断，重试中（第 $($Attempt + 1)/3 次）..."
          Start-Sleep -Seconds ($Attempt * 2)
        }
      }
    }
    if (-not $Downloaded) { throw 'Node 下载未完成，请检查网络或代理设置后重试。' }
    $ActualSha = Get-FileSha256 $Archive
    if ($ActualSha -cne $RuntimeInfo.Sha256) {
      throw "Node 下载校验不一致，已停止安装（期望 $($RuntimeInfo.Sha256)，实测 $ActualSha）。"
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $TempDir)
    $Destination = Join-Path $CacheDir $RuntimeInfo.Folder
    if (Test-Path -LiteralPath $Destination) {
      $ExistingInfo = Get-Item -LiteralPath $Destination
      if ($ExistingInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "目标缓存路径为重解析点/符号链接，已拒绝覆盖：$Destination"
      }
      Remove-Item -LiteralPath $Destination -Recurse -Force
    }
    Move-Item -LiteralPath (Join-Path $TempDir $RuntimeInfo.Folder) -Destination $Destination
    $NodeBin = Join-Path $Destination 'node.exe'
  }
} finally {
  if ($TempDir -and (Test-Path -LiteralPath $TempDir)) {
    Remove-Item -LiteralPath $TempDir -Recurse -Force
  }
}

$NodeDir = Split-Path -Parent $NodeBin
$env:Path = "$NodeDir;$env:Path"
$ResolvedVer = (& $NodeBin --version).Trim()
Write-Host "[quickstart] 使用兼容 Node: $ResolvedVer ($NodeBin)"

Push-Location $Root
try {
  $EnvFile = Join-Path $Root '.env'
  $EnvExample = Join-Path $Root '.env.example'
  if (-not (Test-Path -LiteralPath $EnvFile) -and (Test-Path -LiteralPath $EnvExample)) {
    Copy-Item -LiteralPath $EnvExample -Destination $EnvFile
    Write-Host '[quickstart] 已从 .env.example 创建 .env（后续不会覆盖）。'
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Root 'node_modules'))) {
    Write-Host '[quickstart] 首次安装 npm 依赖（npm ci）...'
    $NpmCmd = Join-Path $NodeDir 'npm.cmd'
    if (Test-Path -LiteralPath $NpmCmd) {
      & $NpmCmd ci
    } else {
      & npm ci
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
  if ($Check) {
    Write-Host '[quickstart] 环境已就绪！运行 .\scripts\quickstart.ps1 即可一键启动体验工作台。'
    exit 0
  }
  $DemoArgs = @((Join-Path $Root 'scripts\demo-sim2real.mjs'))
  if (-not $NoOpen) { $DemoArgs += '--open' }
  if ($Port) { $DemoArgs += @('--port', $Port) }
  & $NodeBin @DemoArgs
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
