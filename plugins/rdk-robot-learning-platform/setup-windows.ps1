$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$root = [IO.Path]::GetDirectoryName($env:RDK_PLUGIN_SETUP_FILE)
if (-not $root) { throw 'Run setup-windows.cmd from the complete plugin folder.' }
function Test-CompatibleNode([string]$executable) {
  if (-not $executable -or -not (Test-Path -LiteralPath $executable -PathType Leaf)) { return $false }
  & $executable -e 'const v=process.versions.node.match(/\d+/g).map(Number);process.exit((v[0]===22&&(v[1]>22||(v[1]===22&&v[2]>=2)))||(v[0]===24&&v[1]>=15)||v[0]>=26?0:1)' 2>$null | Out-Null
  return $LASTEXITCODE -eq 0
}
function Get-FileSha256Hex([string]$filePath) {
  $sha256 = [Security.Cryptography.SHA256]::Create()
  $stream = $null
  try {
    $stream = [IO.File]::OpenRead($filePath)
    return ([BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant())
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
    $sha256.Dispose()
  }
}
$nodeCandidates = @()
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if ($nodeCommand) { $nodeCandidates += $nodeCommand.Source }
if ($env:NVM_SYMLINK) { $nodeCandidates += (Join-Path $env:NVM_SYMLINK 'node.exe') }
if ($env:ProgramFiles) { $nodeCandidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
if ($env:LOCALAPPDATA) { $nodeCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
$nodeCandidates += (Join-Path $HOME '.volta\bin\node.exe')
$nodeCandidates += (Join-Path $root 'mcp\runtime\node.exe')
$node = $null
foreach ($candidate in ($nodeCandidates | Select-Object -Unique)) {
  if (Test-CompatibleNode $candidate) { $node = $candidate; break }
}
$temp = $null
try {
  if (-not (Test-CompatibleNode $node)) {
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { $target = 'win32-arm64' }
    elseif ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'AMD64') { $target = 'win32-x64' }
    else { throw 'This installer requires 64-bit Windows (x64 or ARM64).' }
    $manifest = Get-Content -LiteralPath (Join-Path $root 'runtime-downloads.json') -Raw | ConvertFrom-Json
    $runtime = $manifest.targets.$target
    if (-not $runtime -or -not $runtime.url.StartsWith('https://nodejs.org/dist/') -or $runtime.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Runtime source or checksum is invalid.' }
    $cacheBase = if ($env:RDK_PLUGIN_RUNTIME_CACHE) { $env:RDK_PLUGIN_RUNTIME_CACHE } else { Join-Path $HOME '.config\rdk-robot-learning-platform\runtimes' }
    $cache = Join-Path (Join-Path $cacheBase ('v' + $manifest.version)) $target
    $destination = Join-Path $cache $runtime.folder
    $node = Join-Path $destination 'node.exe'
    if (-not (Test-CompatibleNode $node)) {
      New-Item -ItemType Directory -Path $cache -Force | Out-Null
      try {
        $drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($cache))
        if ($drive.AvailableFreeSpace -lt (256MB)) {
          throw 'Insufficient disk space: at least 256MB free space is required to prepare Node.js.'
        }
      } catch {
        if ($_.Exception.Message -like '*Insufficient disk space*') { throw }
      }
      $temp = Join-Path $cache ('.download.' + [Guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $temp | Out-Null
      $archive = Join-Path $temp 'node.zip'
      Write-Host ('Preparing verified Node.js ' + $manifest.version + ' for this Windows user...')
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $downloaded = $false
      for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
          Invoke-WebRequest -UseBasicParsing -Uri $runtime.url -OutFile $archive -TimeoutSec 180
          $downloaded = $true
          break
        } catch {
          if ($attempt -lt 3) {
            Write-Host ('Download interrupted; retrying (' + ($attempt + 1) + '/3)...')
            Start-Sleep -Seconds ($attempt * 2)
          }
        }
      }
      if (-not $downloaded) { throw 'Runtime download did not finish; check your network and retry.' }
      $actual = Get-FileSha256Hex $archive
      if ($actual -cne $runtime.sha256) { throw 'Runtime checksum mismatch; installation stopped.' }
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($archive, $temp)
      if (Test-Path -LiteralPath $destination) {
        $existingInfo = Get-Item -LiteralPath $destination
        if ($existingInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) {
          throw 'Existing runtime path is a symlink or reparse point; installation stopped.'
        }
        Remove-Item -LiteralPath $destination -Recurse -Force
      }
      Move-Item -LiteralPath (Join-Path $temp $runtime.folder) -Destination $destination
    }
  }
  $forwardedArgs = @()
  if ($args.Count -gt 0) {
    $forwardedArgs = @($args)
  } else {
    for ($i = 0; $i -lt 16; $i++) {
      $value = [Environment]::GetEnvironmentVariable("RDK_SETUP_ARG_$i")
      if ($null -ne $value -and $value -ne '') { $forwardedArgs += $value }
    }
  }
  if ($env:RDK_PLUGIN_SETUP_HOST -eq 'qoder') {
    & $node (Join-Path $root 'setup.mjs') --host qoder @forwardedArgs
  } else {
    & $node (Join-Path $root 'setup.mjs') @forwardedArgs
  }
  if ($LASTEXITCODE -ne 0) { throw 'Plugin configuration was not completed. Read the message above.' }
} finally {
  if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
