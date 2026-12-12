# Builds focus-guard.exe with the .NET Framework compiler that ships with Windows (no SDK needed).
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$bin = Join-Path $here 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null
$out = Join-Path $bin 'focus-guard.exe'
$src = Join-Path $here 'Guard.cs'

# Skip when up to date, so a build while a session is locked does not need to replace the running exe.
if ((Test-Path $out) -and ((Get-Item $out).LastWriteTimeUtc -ge (Get-Item $src).LastWriteTimeUtc)) { exit 0 }

# A running guard keeps its exe open, but Windows lets an open exe be renamed: move it aside so the
# new one can be written. The running app keeps the old guard until it is restarted.
$old = Join-Path $bin 'focus-guard.old.exe'
Remove-Item $old -Force -ErrorAction SilentlyContinue
if (Test-Path $out) {
  try { Remove-Item $out -Force -ErrorAction Stop } catch { if (-not (Test-Path $old)) { Rename-Item $out $old } }
}

& $csc /nologo /target:winexe /platform:x64 /optimize+ /out:$out /reference:System.Windows.Forms.dll $src
if ($LASTEXITCODE -ne 0) { throw 'guard build failed' }
