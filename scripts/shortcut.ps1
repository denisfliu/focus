# Adds a "Focus" entry to the Start Menu that opens the app without a console window.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw 'Run npm install first.' }
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Focus.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = $electron
$s.Arguments = '"' + $root + '"'
$s.WorkingDirectory = $root
$s.Save()
Write-Output "Created $lnk"
