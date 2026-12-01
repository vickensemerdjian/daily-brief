param(
  [switch]$SmokeTest,
  [switch]$Debug,
  [switch]$SetupOnly
)

$ErrorActionPreference = "Stop"

$WinDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $WinDir
$VenvDir = Join-Path $WinDir ".venv"
$PythonExe = Join-Path $VenvDir "Scripts\python.exe"
$PythonwExe = Join-Path $VenvDir "Scripts\pythonw.exe"
$ReqFile = Join-Path $WinDir "requirements.txt"
$AppScript = Join-Path $WinDir "morning_brief.py"
$MarkerFile = Join-Path $VenvDir ".deps_installed"

function Find-SystemPython {
  if (Get-Command py -ErrorAction SilentlyContinue) {
    return @("py", "-3")
  }
  if (Get-Command python -ErrorAction SilentlyContinue) {
    return @("python")
  }
  throw "Python 3.10+ is required on Windows. Install it from https://www.python.org/downloads/ or winget install Python.Python.3.12"
}

if (-not (Test-Path $PythonExe)) {
  Write-Host "==> Creating Python virtual environment in windows\.venv"
  $sysPy = Find-SystemPython
  if ($sysPy.Length -gt 1) {
    & $sysPy[0] $sysPy[1] -m venv $VenvDir
  } else {
    & $sysPy[0] -m venv $VenvDir
  }
}

$reqHash = (Get-FileHash $ReqFile -Algorithm SHA256).Hash
$installedHash = if (Test-Path $MarkerFile) { (Get-Content $MarkerFile -Raw).Trim() } else { "" }

if ($reqHash -ne $installedHash) {
  Write-Host "==> Installing Windows dependencies (pywebview)"
  & $PythonExe -m pip install --upgrade pip
  & $PythonExe -m pip install -r $ReqFile
  Set-Content -Path $MarkerFile -Value $reqHash -NoNewline
}

if ($SetupOnly) {
  Write-Host "==> Setup complete."
  exit 0
}

Set-Location $RepoRoot

if ($SmokeTest) {
  & $PythonExe $AppScript --smoke-test
  exit $LASTEXITCODE
}

if ($Debug) {
  & $PythonExe $AppScript --debug
  exit $LASTEXITCODE
}

if (Test-Path $PythonwExe) {
  Start-Process -FilePath $PythonwExe -ArgumentList "`"$AppScript`"" -WorkingDirectory $RepoRoot
} else {
  & $PythonExe $AppScript
}
