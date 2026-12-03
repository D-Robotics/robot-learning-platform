$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Get-NativeArchitecture {
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class RdkPortableStudioArchitecture {
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWow64Process2(
        IntPtr process, out ushort processMachine, out ushort nativeMachine);

    public static ushort NativeMachine() {
        using (Process process = Process.GetCurrentProcess()) {
            ushort processMachine, nativeMachine;
            return IsWow64Process2(process.Handle, out processMachine, out nativeMachine)
                ? nativeMachine : (ushort)0;
        }
    }
}
'@
    switch ([RdkPortableStudioArchitecture]::NativeMachine()) {
      0xAA64 { return 'arm64' }
      0x8664 { return 'x64' }
    }
  } catch {
    # Fall back to the OS-provided environment when the native call is unavailable.
  }
  if ($env:PROCESSOR_ARCHITEW6432 -eq 'ARM64' -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
    return 'arm64'
  }
  if ($env:PROCESSOR_ARCHITEW6432 -eq 'AMD64' -or $env:PROCESSOR_ARCHITECTURE -eq 'AMD64') {
    return 'x64'
  }
  throw 'This package requires 64-bit Windows (x64 or ARM64).'
}

$root = [IO.Path]::GetDirectoryName($env:RDK_PORTABLE_STUDIO_SETUP_FILE)
$directory = Join-Path $root 'mcp/runtime'
$node = Join-Path $directory 'node.exe'
if (-not (Test-Path -LiteralPath (Join-Path $directory 'provenance.json') -PathType Leaf)) {
  if ((Get-NativeArchitecture) -ne 'x64') {
    $fallback = Join-Path $root 'setup-windows.ps1'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) {
      Write-Host 'Detected Windows ARM64; switching to verified ARM64 Node.js runtime setup...'
      $env:RDK_PLUGIN_SETUP_FILE = $fallback
      $forwardedArgs = @()
      if ($args.Count -gt 0) {
        $forwardedArgs = @($args)
      } else {
        for ($i = 0; $i -lt 16; $i++) {
          $value = [Environment]::GetEnvironmentVariable("RDK_PORTABLE_SETUP_ARG_$i")
          if ($null -ne $value -and $value -ne '') {
            [Environment]::SetEnvironmentVariable("RDK_SETUP_ARG_$i", $value, 'Process')
            $forwardedArgs += $value
          }
        }
      }
      & ([ScriptBlock]::Create([IO.File]::ReadAllText($fallback))) @forwardedArgs
      exit $LASTEXITCODE
    }
    throw 'The Windows runtime in this combined package requires Windows x64.'
  }
  $directory = Join-Path $directory 'win32-x64'
}
$runtime = Get-Content -LiteralPath (Join-Path $directory 'provenance.json') -Raw | ConvertFrom-Json
$info = Get-Item -LiteralPath $node
if ($info.PSIsContainer -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $runtime.binarySha256 -cnotmatch '^[a-f0-9]{64}$') {
  throw 'Node checksum failed. Extract the verified archive again.'
}

# Windows PowerShell inherits module paths from the host terminal. Use the
# .NET checksum API even when Get-FileHash cannot be imported.
$sha256 = [Security.Cryptography.SHA256]::Create()
$stream = $null
try {
  $stream = [IO.File]::OpenRead($node)
  $digest = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
} finally {
  if ($null -ne $stream) { $stream.Dispose() }
  $sha256.Dispose()
}
if ($digest -cne $runtime.binarySha256) {
  throw 'Node checksum failed. Extract the verified archive again.'
}
$forwardedArgs = @()
if ($args.Count -gt 0) {
  $forwardedArgs = @($args)
} else {
  for ($i = 0; $i -lt 16; $i++) {
    $value = [Environment]::GetEnvironmentVariable("RDK_PORTABLE_SETUP_ARG_$i")
    if ($null -ne $value -and $value -ne '') { $forwardedArgs += $value }
  }
}
& $node (Join-Path $root 'setup-studio.mjs') @forwardedArgs
exit $LASTEXITCODE
