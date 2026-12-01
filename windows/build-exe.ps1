param(
  [switch]$OneFile
)

$ErrorActionPreference = "Stop"

$WinDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $WinDir
$VenvDir = Join-Path $WinDir ".venv"
$PythonExe = Join-Path $VenvDir "Scripts\python.exe"

& (Join-Path $WinDir "run.ps1") -SetupOnly

Write-Host "==> Ensuring PyInstaller is installed"
& $PythonExe -m pip install "pyinstaller>=6.0"

$WorkDir = Join-Path $WinDir "build"
$DistDir = Join-Path $WinDir "dist"

$pyiArgs = @(
  "-m", "PyInstaller",
  "--noconfirm",
  "--clean",
  "--windowed",
  "--name", "MorningBrief",
  "--distpath", $DistDir,
  "--workpath", $WorkDir,
  "--specpath", $WinDir,
  "--paths", $WinDir,
  "--add-data", "$(Join-Path $RepoRoot 'src');src",
  "--add-data", "$(Join-Path $RepoRoot 'icons');icons",
  "--add-data", "$(Join-Path $WinDir 'mb\shim.js');mb"
)

if ($OneFile) {
  $pyiArgs += "--onefile"
}

$pyiArgs += (Join-Path $WinDir "morning_brief.py")

Write-Host "==> Building MorningBrief.exe"
& $PythonExe @pyiArgs
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

Write-Host "==> Built: $DistDir"
